CREATE UNIQUE INDEX shopify_connection_id ON hub.source_connections(id) WHERE provider='shopify';
CREATE UNIQUE INDEX shopify_store_connection ON hub.source_connections(tenant_id,store_id) WHERE provider='shopify';

CREATE TABLE identity.shopify_auth_flows (
  state_hash text PRIMARY KEY CHECK(length(state_hash)=64),
  session_hash text NOT NULL REFERENCES identity.sessions(token_hash) ON DELETE CASCADE,
  tenant_id uuid NOT NULL, connection_id uuid NOT NULL, shop text NOT NULL,
  consumed boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
REVOKE ALL ON identity.shopify_auth_flows FROM commerce_auth;

CREATE TABLE hub.shopify_webhook_receipts (
  tenant_id uuid NOT NULL, connection_id uuid NOT NULL,
  delivery_id uuid NOT NULL, topic text NOT NULL, shop text NOT NULL,
  body_hash text NOT NULL CHECK(body_hash ~ '^[a-f0-9]{64}$'),
  payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,connection_id,delivery_id),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
ALTER TABLE hub.shopify_webhook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.shopify_webhook_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped_read ON hub.shopify_webhook_receipts FOR SELECT USING(hub.tenant_scope(tenant_id));
GRANT SELECT ON hub.shopify_webhook_receipts TO commerce_app;

CREATE FUNCTION hub.begin_shopify_flow(p_session text,p_tenant uuid,p_store uuid,p_shop text,p_state text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
DECLARE actor uuid; connection uuid; existing_shop text;
BEGIN
  SELECT s.user_id INTO actor FROM identity.sessions s JOIN hub.memberships m ON m.user_id=s.user_id
  WHERE s.token_hash=p_session AND s.expires_at>now() AND m.tenant_id=p_tenant AND m.role IN ('owner','admin');
  IF actor IS NULL THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
  IF p_shop !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$' OR length(p_state)<>64 THEN
    RAISE EXCEPTION 'Invalid Shopify flow' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM hub.stores WHERE tenant_id=p_tenant AND id=p_store FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Store not found' USING ERRCODE='42501'; END IF;
  SELECT id,settings->>'shop' INTO connection,existing_shop FROM hub.source_connections
  WHERE tenant_id=p_tenant AND store_id=p_store AND provider='shopify';
  IF connection IS NOT NULL AND existing_shop IS NULL THEN
    UPDATE hub.source_connections SET settings=jsonb_build_object('shop',p_shop,'historyAccess','unknown') WHERE tenant_id=p_tenant AND id=connection;
    existing_shop:=p_shop;
  END IF;
  IF connection IS NOT NULL AND existing_shop IS DISTINCT FROM p_shop THEN
    RAISE EXCEPTION 'Store already assigned to another Shopify shop' USING ERRCODE='23514';
  END IF;
  IF connection IS NULL THEN
    INSERT INTO hub.source_connections(tenant_id,store_id,provider,settings)
    VALUES(p_tenant,p_store,'shopify',jsonb_build_object('shop',p_shop,'historyAccess','unknown')) RETURNING id INTO connection;
  END IF;
  DELETE FROM identity.shopify_auth_flows WHERE expires_at<=now();
  INSERT INTO identity.shopify_auth_flows(state_hash,session_hash,tenant_id,connection_id,shop)
  VALUES(p_state,p_session,p_tenant,connection,p_shop);
  RETURN connection;
END $$;

CREATE FUNCTION hub.consume_shopify_flow(p_session text,p_state text)
RETURNS TABLE(tenant_id uuid,connection_id uuid,shop text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
  UPDATE identity.shopify_auth_flows f SET consumed=true
  FROM identity.sessions s,hub.memberships m
  WHERE f.state_hash=p_state AND f.session_hash=p_session AND NOT f.consumed AND f.expires_at>now()
    AND s.token_hash=p_session AND s.expires_at>now() AND m.user_id=s.user_id
    AND m.tenant_id=f.tenant_id AND m.role IN ('owner','admin')
  RETURNING f.tenant_id,f.connection_id,f.shop
$$;

CREATE FUNCTION hub.finish_shopify_flow(p_session text,p_state text,p_envelope jsonb,p_scopes text[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
DECLARE flow identity.shopify_auth_flows%ROWTYPE; actor uuid; job uuid;
BEGIN
  SELECT f.* INTO flow FROM identity.shopify_auth_flows f JOIN identity.sessions s ON s.token_hash=f.session_hash
  JOIN hub.memberships m ON m.user_id=s.user_id AND m.tenant_id=f.tenant_id
  WHERE f.state_hash=p_state AND f.session_hash=p_session AND f.consumed AND f.expires_at>now()
    AND s.expires_at>now() AND m.role IN ('owner','admin') FOR UPDATE OF f;
  IF NOT FOUND THEN RAISE EXCEPTION 'Sign-in expired or access revoked' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_envelope)<>'object' OR COALESCE(p_envelope->>'version','') NOT IN ('1','2') THEN
    RAISE EXCEPTION 'Invalid credential envelope' USING ERRCODE='23514';
  END IF;
  UPDATE hub.source_connections SET credential_envelope=p_envelope,status='connected',
    settings=settings || jsonb_build_object('authorizedAt',now(),'webhookGeneration',gen_random_uuid(),'initialized',false,'grantedScopes',to_jsonb(p_scopes),'historyAccess',
      CASE WHEN 'read_all_orders'=ANY(p_scopes) THEN 'all_orders' ELSE 'last_60_days' END)
  WHERE tenant_id=flow.tenant_id AND id=flow.connection_id AND settings->>'shop'=flow.shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Connection changed' USING ERRCODE='42501'; END IF;
  UPDATE hub.jobs SET status='dead_letter',error_code='reauthorized' WHERE tenant_id=flow.tenant_id AND payload->>'connectionId'=flow.connection_id::text AND kind IN ('shopify.initialize','shopify.sync') AND status IN ('pending','running');
  INSERT INTO hub.jobs(tenant_id,kind,payload)
  VALUES(flow.tenant_id,'shopify.initialize',jsonb_build_object('connectionId',flow.connection_id)) RETURNING id INTO job;
  INSERT INTO hub.outbox(tenant_id,job_id) VALUES(flow.tenant_id,job);
  SELECT user_id INTO actor FROM identity.sessions WHERE token_hash=p_session;
  INSERT INTO hub.audit_events(tenant_id,actor_id,action,entity_id)
  VALUES(flow.tenant_id,actor,'shopify.authorized',flow.connection_id);
  DELETE FROM identity.shopify_auth_flows WHERE state_hash=p_state;
  RETURN flow.connection_id;
END $$;

CREATE FUNCTION hub.receive_shopify_webhook(p_connection uuid,p_shop text,p_delivery uuid,p_topic text,p_hash text,p_payload jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE connection hub.source_connections%ROWTYPE; receipt hub.shopify_webhook_receipts%ROWTYPE; job uuid;
BEGIN
  SELECT * INTO connection FROM hub.source_connections
  WHERE id=p_connection AND provider='shopify' AND settings->>'shop'=p_shop FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown_connection'; END IF;
  SELECT * INTO receipt FROM hub.shopify_webhook_receipts
  WHERE tenant_id=connection.tenant_id AND connection_id=p_connection AND delivery_id=p_delivery;
  IF FOUND THEN
    IF receipt.body_hash=p_hash AND receipt.topic=p_topic AND receipt.shop=p_shop THEN RETURN 'duplicate'; END IF;
    RETURN 'conflict';
  END IF;
  INSERT INTO hub.shopify_webhook_receipts(tenant_id,connection_id,delivery_id,topic,shop,body_hash,payload)
  VALUES(connection.tenant_id,p_connection,p_delivery,p_topic,p_shop,p_hash,p_payload);
  IF p_topic IN ('app/uninstalled','shop/redact') THEN
    UPDATE hub.source_connections SET status='paused',credential_envelope=NULL
    WHERE tenant_id=connection.tenant_id AND id=p_connection;
  END IF;
  INSERT INTO hub.jobs(tenant_id,kind,payload)
  VALUES(connection.tenant_id,'shopify.webhook',jsonb_build_object('connectionId',p_connection,'deliveryId',p_delivery,'topic',p_topic,'generation',connection.settings->>'webhookGeneration'))
  RETURNING id INTO job;
  INSERT INTO hub.outbox(tenant_id,job_id) VALUES(connection.tenant_id,job);
  RETURN 'accepted';
END $$;

REVOKE ALL ON FUNCTION hub.begin_shopify_flow(text,uuid,uuid,text,text),
  hub.consume_shopify_flow(text,text),hub.finish_shopify_flow(text,text,jsonb,text[]),
  hub.receive_shopify_webhook(uuid,text,uuid,text,text,jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA hub TO commerce_auth;
GRANT EXECUTE ON FUNCTION hub.begin_shopify_flow(text,uuid,uuid,text,text),
  hub.consume_shopify_flow(text,text),hub.finish_shopify_flow(text,text,jsonb,text[]),
  hub.receive_shopify_webhook(uuid,text,uuid,text,text,jsonb) TO commerce_auth;
