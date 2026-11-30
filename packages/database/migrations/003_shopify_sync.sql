DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='commerce_worker') THEN CREATE ROLE commerce_worker NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF; END $$;
GRANT USAGE ON SCHEMA hub TO commerce_worker;
ALTER TABLE hub.source_connections ADD COLUMN worker_owner uuid;
ALTER TABLE hub.source_connections ADD COLUMN worker_until timestamptz;
ALTER TABLE hub.source_connections ADD COLUMN worker_fence bigint NOT NULL DEFAULT 0;
ALTER TABLE hub.jobs ADD COLUMN connection_id uuid;
ALTER TABLE hub.jobs ADD COLUMN worker_owner uuid;
ALTER TABLE hub.jobs ADD COLUMN lease_until timestamptz;
ALTER TABLE hub.jobs ADD COLUMN fence bigint NOT NULL DEFAULT 0;
ALTER TABLE hub.jobs ADD COLUMN progress jsonb NOT NULL DEFAULT '{}';
ALTER TABLE hub.jobs ADD COLUMN error_code text;
ALTER TABLE hub.jobs ADD FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id);
UPDATE hub.jobs SET connection_id=(payload->>'connectionId')::uuid WHERE kind LIKE 'shopify.%';
CREATE INDEX shopify_job_ready ON hub.jobs(available_at,created_at) WHERE kind LIKE 'shopify.%';

CREATE TABLE hub.shopify_entity_state (
  tenant_id uuid NOT NULL,connection_id uuid NOT NULL,entity_type text NOT NULL,external_id text NOT NULL,
  created_at timestamptz,deleted_version numeric(20,0),last_version numeric(20,0) NOT NULL DEFAULT 0,metadata jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(tenant_id,connection_id,entity_type,external_id),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
CREATE TABLE hub.shopify_suppressed_subjects (
  tenant_id uuid NOT NULL,connection_id uuid NOT NULL,subject_hash text NOT NULL,
  PRIMARY KEY(tenant_id,connection_id,subject_hash),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
CREATE TABLE hub.shopify_privacy_exports (
  tenant_id uuid NOT NULL,connection_id uuid NOT NULL,delivery_id uuid NOT NULL,
  envelope jsonb NOT NULL,expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  PRIMARY KEY(tenant_id,connection_id,delivery_id),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['shopify_entity_state','shopify_suppressed_subjects','shopify_privacy_exports'] LOOP
    EXECUTE format('ALTER TABLE hub.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE hub.%I FORCE ROW LEVEL SECURITY',t);
  END LOOP;
END $$;
CREATE POLICY owner_read ON hub.shopify_privacy_exports FOR SELECT
USING(hub.tenant_scope(tenant_id) AND hub.member_role(tenant_id) IN ('owner','admin') AND expires_at>now());
GRANT SELECT ON hub.shopify_privacy_exports TO commerce_app;

CREATE FUNCTION hub.schedule_shopify_jobs() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE c record; job uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(794323);
  UPDATE hub.jobs j SET connection_id=(j.payload->>'connectionId')::uuid
  WHERE j.kind LIKE 'shopify.%' AND j.connection_id IS NULL;
  UPDATE hub.jobs j SET status='dead_letter',error_code='connection_paused'
  FROM hub.source_connections c WHERE j.tenant_id=c.tenant_id AND j.connection_id=c.id
    AND c.status='paused' AND j.status IN ('pending','running')
    AND NOT (j.kind='shopify.webhook' AND j.payload->>'topic' IN ('app/uninstalled','shop/redact','customers/redact','customers/data_request'));
  FOR c IN SELECT sc.* FROM hub.source_connections sc
    WHERE sc.provider='shopify' AND sc.status IN ('connected','syncing','error')
    AND sc.credential_envelope IS NOT NULL
    AND sc.settings->>'initialized'='true'
    AND COALESCE((sc.settings->>'nextSyncAt')::timestamptz,'epoch'::timestamptz)<=now()
    AND NOT EXISTS(SELECT 1 FROM hub.jobs j WHERE j.tenant_id=sc.tenant_id
      AND j.connection_id=sc.id AND j.kind IN ('shopify.initialize','shopify.sync') AND j.status IN ('pending','running'))
  LOOP
    INSERT INTO hub.jobs(tenant_id,connection_id,kind,payload)
    VALUES(c.tenant_id,c.id,'shopify.sync',jsonb_build_object('connectionId',c.id)) RETURNING id INTO job;
    INSERT INTO hub.outbox(tenant_id,job_id) VALUES(c.tenant_id,job);
  END LOOP;
  DELETE FROM hub.shopify_privacy_exports WHERE expires_at<=now();
END $$;

CREATE FUNCTION hub.claim_shopify_job(p_worker uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE; connection hub.source_connections%ROWTYPE; store hub.stores%ROWTYPE; receipt jsonb; watermark jsonb;
BEGIN
  SELECT j.* INTO job FROM hub.jobs j JOIN hub.source_connections c ON c.tenant_id=j.tenant_id AND c.id=j.connection_id
  WHERE j.kind IN ('shopify.initialize','shopify.sync','shopify.webhook')
    AND j.available_at<=now() AND (j.status='pending' OR (j.status='running' AND j.lease_until<now()))
    AND (c.worker_until IS NULL OR c.worker_until<now())
    AND (c.status<>'paused' OR j.payload->>'topic' IN ('app/uninstalled','shop/redact','customers/redact','customers/data_request'))
  ORDER BY CASE WHEN j.payload->>'topic' IN ('shop/redact','customers/redact','customers/data_request','app/uninstalled') THEN 0 ELSE 1 END,j.available_at,j.created_at
  LIMIT 1 FOR UPDATE OF j,c SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE hub.source_connections SET worker_owner=p_worker,worker_until=now()+interval '5 minutes',worker_fence=worker_fence+1
  WHERE tenant_id=job.tenant_id AND id=job.connection_id RETURNING * INTO connection;
  UPDATE hub.jobs SET status='running',worker_owner=p_worker,lease_until=connection.worker_until,fence=connection.worker_fence
  WHERE tenant_id=job.tenant_id AND id=job.id RETURNING * INTO job;
  UPDATE hub.outbox SET dispatched_at=now() WHERE tenant_id=job.tenant_id AND job_id=job.id;
  SELECT * INTO store FROM hub.stores WHERE tenant_id=job.tenant_id AND id=connection.store_id;
  IF job.kind='shopify.webhook' THEN
    SELECT jsonb_build_object('payload',r.payload,'topic',r.topic,'receivedAt',r.received_at,'deliveryId',r.delivery_id)
    INTO receipt FROM hub.shopify_webhook_receipts r WHERE r.tenant_id=job.tenant_id
      AND r.connection_id=job.connection_id AND r.delivery_id=(job.payload->>'deliveryId')::uuid;
  END IF;
  SELECT cursor INTO watermark FROM hub.sync_checkpoints WHERE tenant_id=job.tenant_id AND connection_id=job.connection_id AND object_type='shopify';
  INSERT INTO hub.sync_runs(id,tenant_id,connection_id,status,started_at)
  VALUES(job.id,job.tenant_id,job.connection_id,'running',now()) ON CONFLICT(tenant_id,id) DO UPDATE SET status='running',error_code=NULL;
  RETURN jsonb_build_object('id',job.id,'tenant',job.tenant_id,'connection',job.connection_id,'kind',job.kind,
    'generation',job.payload->>'generation','fence',job.fence,'attempts',job.attempts,'progress',job.progress,'settings',connection.settings,
    'envelope',connection.credential_envelope,'store',to_jsonb(store),'receipt',receipt,'watermark',watermark);
END $$;

CREATE FUNCTION hub.assert_shopify_lease(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint)
RETURNS hub.jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE;
BEGIN
  SELECT j.* INTO job FROM hub.jobs j JOIN hub.source_connections c ON c.tenant_id=j.tenant_id AND c.id=j.connection_id
  WHERE j.tenant_id=p_tenant AND j.id=p_job AND j.status='running' AND j.worker_owner=p_worker
    AND j.fence=p_fence AND j.lease_until>now() AND c.worker_owner=p_worker AND c.worker_fence=p_fence AND c.worker_until>now()
  FOR UPDATE OF j,c;
  IF NOT FOUND THEN RAISE EXCEPTION 'Worker lease expired' USING ERRCODE='42501'; END IF;
  UPDATE hub.jobs SET lease_until=now()+interval '5 minutes' WHERE tenant_id=p_tenant AND id=p_job;
  UPDATE hub.source_connections SET worker_until=now()+interval '5 minutes' WHERE tenant_id=p_tenant AND id=job.connection_id;
  RETURN job;
END $$;

CREATE FUNCTION hub.save_shopify_progress(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_progress jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  UPDATE hub.jobs SET progress=p_progress WHERE tenant_id=p_tenant AND id=p_job;
  INSERT INTO hub.sync_checkpoints(tenant_id,connection_id,object_type,cursor,fence)
  VALUES(p_tenant,job.connection_id,'job:'||p_job,p_progress,p_fence)
  ON CONFLICT(tenant_id,connection_id,object_type) DO UPDATE SET cursor=excluded.cursor,fence=excluded.fence,updated_at=now();
END $$;

CREATE FUNCTION hub.finish_shopify_job(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_done boolean,p_delay integer,p_error text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE; next_job uuid; final_status text;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  final_status:=CASE WHEN p_done THEN 'succeeded' WHEN p_error IS NOT NULL AND job.attempts>=7 THEN 'dead_letter' ELSE 'pending' END;
  UPDATE hub.jobs SET status=final_status,worker_owner=NULL,lease_until=NULL,
    available_at=now()+make_interval(secs=>GREATEST(1,LEAST(p_delay,86400))),
    attempts=attempts+CASE WHEN p_error IS NULL THEN 0 ELSE 1 END,error_code=p_error
  WHERE tenant_id=p_tenant AND id=p_job;
  UPDATE hub.source_connections SET worker_owner=NULL,worker_until=NULL,
    status=CASE WHEN status='paused' THEN status WHEN p_error IS NOT NULL THEN 'error'
      WHEN p_done AND COALESCE((job.progress->>'quarantined')::integer,0)>0 THEN 'error' WHEN p_done THEN 'connected' ELSE 'syncing' END
  WHERE tenant_id=p_tenant AND id=job.connection_id;
  UPDATE hub.sync_runs SET status=CASE WHEN p_done THEN 'succeeded' WHEN final_status='dead_letter' THEN 'dead_letter' ELSE 'running' END,
    error_code=p_error,finished_at=CASE WHEN p_done OR final_status='dead_letter' THEN now() ELSE NULL END,
    rows_synced=COALESCE((job.progress->>'rows')::bigint,0)
  WHERE tenant_id=p_tenant AND id=p_job;
  IF p_done AND job.kind='shopify.initialize' THEN
    UPDATE hub.source_connections SET settings=settings||jsonb_build_object('initialized',true,'nextSyncAt',now())
    WHERE tenant_id=p_tenant AND id=job.connection_id;
  END IF;
  IF p_done AND job.kind='shopify.sync' THEN
    INSERT INTO hub.sync_checkpoints(tenant_id,connection_id,object_type,cursor,fence)
    VALUES(p_tenant,job.connection_id,'shopify',jsonb_build_object('watermark',job.progress->>'until'),p_fence)
    ON CONFLICT(tenant_id,connection_id,object_type) DO UPDATE SET cursor=excluded.cursor,fence=excluded.fence,updated_at=now();
    UPDATE hub.source_connections SET settings=settings||jsonb_build_object('quarantineCount',COALESCE((job.progress->>'quarantined')::integer,0),'historyFrom',job.progress->>'since','nextSyncAt',CASE WHEN (settings->>'syncRequestedAt')::timestamptz>(job.progress->>'until')::timestamptz THEN now() ELSE now()+interval '15 minutes' END,'lastFullSyncAt',CASE WHEN job.progress->>'full'='true' THEN job.progress->>'until' ELSE settings->>'lastFullSyncAt' END)
    WHERE tenant_id=p_tenant AND id=job.connection_id;
  END IF;
END $$;

CREATE FUNCTION hub.shopify_entity(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_type text,p_id text,p_created timestamptz,p_deleted numeric,p_metadata jsonb DEFAULT '{}',p_version numeric DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE; entity hub.shopify_entity_state%ROWTYPE;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  INSERT INTO hub.shopify_entity_state(tenant_id,connection_id,entity_type,external_id,created_at,deleted_version,metadata,last_version)
  VALUES(p_tenant,job.connection_id,p_type,p_id,p_created,p_deleted,p_metadata,p_version)
  ON CONFLICT(tenant_id,connection_id,entity_type,external_id) DO UPDATE
    SET deleted_version=GREATEST(hub.shopify_entity_state.deleted_version,excluded.deleted_version),
      created_at=COALESCE(hub.shopify_entity_state.created_at,excluded.created_at),
      metadata=hub.shopify_entity_state.metadata||excluded.metadata,last_version=GREATEST(hub.shopify_entity_state.last_version,excluded.last_version)
  RETURNING * INTO entity;
  RETURN jsonb_build_object('createdAt',entity.created_at,'deletedVersion',entity.deleted_version::text);
END $$;

CREATE FUNCTION hub.shopify_privacy_state(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_action text,p_values jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE; hash text; result boolean;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  IF p_action<>'suppressed' AND (job.kind<>'shopify.webhook' OR
    (p_action='export' AND COALESCE(job.payload->>'topic','')<>'customers/data_request') OR
    (p_action<>'export' AND COALESCE(job.payload->>'topic','') NOT IN ('customers/redact','customers/delete','shop/redact'))) THEN
    RAISE EXCEPTION 'Verified privacy delivery required' USING ERRCODE='42501';
  END IF;
  IF p_action='suppressed' THEN
    SELECT EXISTS(SELECT 1 FROM hub.shopify_suppressed_subjects s WHERE s.tenant_id=p_tenant
      AND s.connection_id=job.connection_id AND s.subject_hash IN (SELECT jsonb_array_elements_text(p_values))) INTO result;
    RETURN to_jsonb(result);
  ELSIF p_action='suppress' THEN
    FOR hash IN SELECT jsonb_array_elements_text(p_values) LOOP
      INSERT INTO hub.shopify_suppressed_subjects VALUES(p_tenant,job.connection_id,hash) ON CONFLICT DO NOTHING;
    END LOOP;
    RETURN 'true';
  ELSIF p_action='export' THEN
    INSERT INTO hub.shopify_privacy_exports(tenant_id,connection_id,delivery_id,envelope)
    VALUES(p_tenant,job.connection_id,(job.payload->>'deliveryId')::uuid,p_values)
    ON CONFLICT(tenant_id,connection_id,delivery_id) DO UPDATE SET envelope=excluded.envelope,expires_at=now()+interval '24 hours';
    RETURN 'true';
  ELSIF p_action='redact_receipts' THEN
    UPDATE hub.shopify_webhook_receipts SET payload='{}'
    WHERE tenant_id=p_tenant AND connection_id=job.connection_id AND
      (p_values->>'all'='true' OR payload->'customer'->>'id'=p_values->>'customerId'
        OR payload->>'id'=p_values->>'customerId' AND topic LIKE 'customers/%'
        OR payload->>'admin_graphql_api_id'=p_values->>'customerGid');
    DELETE FROM hub.shopify_privacy_exports WHERE tenant_id=p_tenant AND connection_id=job.connection_id;
    IF p_values->>'all'='true' THEN
      DELETE FROM hub.shopify_suppressed_subjects WHERE tenant_id=p_tenant AND connection_id=job.connection_id;
      UPDATE hub.source_connections SET settings=jsonb_build_object('redacted',true) WHERE tenant_id=p_tenant AND id=job.connection_id;
    END IF;
    DELETE FROM hub.shopify_entity_state WHERE tenant_id=p_tenant AND connection_id=job.connection_id
      AND (p_values->>'all'='true' OR external_id=p_values->>'customerGid'
        OR metadata->>'rootId' IN (SELECT jsonb_array_elements_text(COALESCE(p_values->'orderIds','[]'::jsonb))));
    RETURN 'true';
  END IF;
  RAISE EXCEPTION 'Unknown privacy action' USING ERRCODE='23514';
END $$;

CREATE FUNCTION hub.receive_shopify_shop_webhook(p_shop text,p_delivery uuid,p_topic text,p_hash text,p_payload jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE connection record; result text; accepted boolean:=false;
BEGIN
  FOR connection IN SELECT id FROM hub.source_connections WHERE provider='shopify' AND settings->>'shop'=p_shop AND settings->>'authorizedAt' IS NOT NULL ORDER BY id LOOP
    result:=hub.receive_shopify_webhook(connection.id,p_shop,p_delivery,p_topic,p_hash,p_payload);
    IF result='conflict' THEN RAISE EXCEPTION 'Conflicting webhook delivery' USING ERRCODE='23514'; END IF;
    IF result='accepted' THEN accepted:=true; END IF;
  END LOOP;
  RETURN CASE WHEN accepted THEN 'accepted' ELSE 'duplicate' END;
END $$;

REVOKE ALL ON FUNCTION hub.schedule_shopify_jobs(),hub.claim_shopify_job(uuid),
  hub.assert_shopify_lease(uuid,uuid,uuid,bigint),hub.save_shopify_progress(uuid,uuid,uuid,bigint,jsonb),
  hub.finish_shopify_job(uuid,uuid,uuid,bigint,boolean,integer,text),
  hub.shopify_entity(uuid,uuid,uuid,bigint,text,text,timestamptz,numeric,jsonb,numeric),
  hub.shopify_privacy_state(uuid,uuid,uuid,bigint,text,jsonb),
  hub.receive_shopify_shop_webhook(text,uuid,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.schedule_shopify_jobs(),hub.claim_shopify_job(uuid),hub.assert_shopify_lease(uuid,uuid,uuid,bigint),
  hub.save_shopify_progress(uuid,uuid,uuid,bigint,jsonb),hub.finish_shopify_job(uuid,uuid,uuid,bigint,boolean,integer,text),
  hub.shopify_entity(uuid,uuid,uuid,bigint,text,text,timestamptz,numeric,jsonb,numeric),
  hub.shopify_privacy_state(uuid,uuid,uuid,bigint,text,jsonb),
  hub.receive_shopify_shop_webhook(text,uuid,text,text,jsonb) TO commerce_worker;
GRANT EXECUTE ON FUNCTION hub.receive_shopify_shop_webhook(text,uuid,text,text,jsonb) TO commerce_auth;

CREATE FUNCTION hub.invalidate_shopify_worker() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.credential_envelope IS DISTINCT FROM OLD.credential_envelope OR (NEW.status='paused' AND OLD.status<>'paused') THEN
    NEW.worker_owner:=NULL; NEW.worker_until:=NULL; NEW.worker_fence:=OLD.worker_fence+1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shopify_credential_changed BEFORE UPDATE ON hub.source_connections
FOR EACH ROW WHEN (OLD.provider='shopify') EXECUTE FUNCTION hub.invalidate_shopify_worker();
REVOKE ALL ON FUNCTION hub.invalidate_shopify_worker() FROM PUBLIC;

CREATE FUNCTION hub.shopify_settings(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_values jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_values) AS keys(name) WHERE name NOT IN ('sourceCurrency','sourceTimezone','grantedScopes','historyAccess','initialized','nextSyncAt','syncRequestedAt','uninstalledAt')) THEN
    RAISE EXCEPTION 'Unsupported worker setting' USING ERRCODE='42501';
  END IF;
  UPDATE hub.source_connections SET settings=settings||p_values WHERE tenant_id=p_tenant AND id=job.connection_id;
END $$;

CREATE FUNCTION hub.shopify_reconcile_children(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_root text,p_seen text[],p_version numeric,p_all boolean)
RETURNS TABLE(entity_type text,external_id text,created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  RETURN QUERY WITH RECURSIVE missing AS (
    SELECT s.entity_type,s.external_id FROM hub.shopify_entity_state s
    WHERE s.tenant_id=p_tenant AND s.connection_id=job.connection_id AND s.metadata->>'rootId'=p_root
      AND NOT (s.entity_type||':'||s.external_id=ANY(p_seen))
    UNION
    SELECT s.entity_type,s.external_id FROM hub.shopify_entity_state s JOIN missing m
      ON s.metadata->>'parentId'=m.external_id AND s.metadata->>'parentType'=m.entity_type
    WHERE p_all AND s.tenant_id=p_tenant AND s.connection_id=job.connection_id
  ) UPDATE hub.shopify_entity_state s SET deleted_version=GREATEST(s.deleted_version,p_version)
    FROM missing m WHERE s.tenant_id=p_tenant AND s.connection_id=job.connection_id
      AND s.entity_type=m.entity_type AND s.external_id=m.external_id
  RETURNING s.entity_type,s.external_id,s.created_at;
END $$;

CREATE FUNCTION hub.shopify_missing_roots(p_tenant uuid,p_job uuid,p_worker uuid,p_fence bigint,p_type text,p_seen_at timestamptz,p_since timestamptz DEFAULT NULL)
RETURNS TABLE(entity_type text,external_id text,created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE job hub.jobs%ROWTYPE;
BEGIN
  job:=hub.assert_shopify_lease(p_tenant,p_job,p_worker,p_fence);
  RETURN QUERY SELECT s.entity_type,s.external_id,s.created_at FROM hub.shopify_entity_state s
    WHERE s.tenant_id=p_tenant AND s.connection_id=job.connection_id AND s.entity_type=p_type
      AND s.metadata->>'rootId'=s.external_id AND (s.deleted_version IS NULL OR s.last_version>s.deleted_version)
      AND (p_since IS NULL OR s.created_at>=p_since)
      AND (s.metadata->>'seenAt')::timestamptz<p_seen_at;
END $$;

CREATE FUNCTION hub.receive_shopify_generation(p_connection uuid,p_generation text,p_shop text,p_delivery uuid,p_topic text,p_hash text,p_payload jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
BEGIN
  PERFORM 1 FROM hub.source_connections WHERE id=p_connection AND provider='shopify'
    AND settings->>'shop'=p_shop AND settings->>'webhookGeneration'=p_generation FOR UPDATE;
  IF NOT FOUND THEN RETURN 'duplicate'; END IF;
  UPDATE hub.source_connections SET settings=settings||jsonb_build_object('syncRequestedAt',now())
    WHERE id=p_connection AND provider='shopify' AND p_topic NOT IN ('app/uninstalled','shop/redact','customers/redact','customers/data_request');
  RETURN hub.receive_shopify_webhook(p_connection,p_shop,p_delivery,p_topic,p_hash,p_payload);
END $$;

CREATE FUNCTION hub.retry_shopify_job(p_session text,p_tenant uuid,p_job uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM identity.sessions s JOIN hub.memberships m ON m.user_id=s.user_id
    WHERE s.token_hash=p_session AND s.expires_at>now() AND m.tenant_id=p_tenant AND m.role IN ('owner','admin')) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE='42501';
  END IF;
  UPDATE hub.jobs j SET status='pending',attempts=0,error_code=NULL,available_at=now()
  WHERE j.tenant_id=p_tenant AND j.id=p_job AND j.kind LIKE 'shopify.%' AND j.status IN ('dead_letter','failed');
  IF NOT FOUND THEN RAISE EXCEPTION 'No retryable job' USING ERRCODE='23514'; END IF;
END $$;

CREATE FUNCTION hub.configure_shopify_mapping(p_session text,p_tenant uuid,p_connection uuid,p_mapping jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM identity.sessions s JOIN hub.memberships m ON m.user_id=s.user_id
    WHERE s.token_hash=p_session AND s.expires_at>now() AND m.tenant_id=p_tenant AND m.role IN ('owner','admin')) THEN
    RAISE EXCEPTION 'Access denied' USING ERRCODE='42501';
  END IF;
  UPDATE hub.jobs SET status='dead_letter',error_code='mapping_changed' WHERE tenant_id=p_tenant AND connection_id=p_connection AND kind='shopify.sync' AND status IN ('pending','running');
  UPDATE hub.source_connections SET worker_owner=NULL,worker_until=NULL,worker_fence=worker_fence+1,
    settings=settings||jsonb_build_object('verticalMappings',p_mapping,'mappingChangedAt',now(),'mappingVersion',COALESCE((settings->>'mappingVersion')::integer,0)+1,'lastFullSyncAt',NULL,'nextSyncAt',now())
  WHERE tenant_id=p_tenant AND id=p_connection AND provider='shopify';
  IF NOT FOUND THEN RAISE EXCEPTION 'Connection not found' USING ERRCODE='42501'; END IF;
END $$;

CREATE FUNCTION hub.read_shopify_export(p_session text,p_tenant uuid,p_delivery uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
  SELECT jsonb_build_object('connection',e.connection_id,'envelope',e.envelope)
  FROM hub.shopify_privacy_exports e WHERE e.tenant_id=p_tenant AND e.delivery_id=p_delivery AND e.expires_at>now()
    AND EXISTS(SELECT 1 FROM identity.sessions s JOIN hub.memberships m ON m.user_id=s.user_id
      WHERE s.token_hash=p_session AND s.expires_at>now() AND m.tenant_id=p_tenant AND m.role IN ('owner','admin'))
$$;

REVOKE ALL ON FUNCTION hub.shopify_settings(uuid,uuid,uuid,bigint,jsonb),
  hub.shopify_reconcile_children(uuid,uuid,uuid,bigint,text,text[],numeric,boolean),
  hub.shopify_missing_roots(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz),
  hub.receive_shopify_generation(uuid,text,text,uuid,text,text,jsonb),
  hub.retry_shopify_job(text,uuid,uuid),hub.configure_shopify_mapping(text,uuid,uuid,jsonb),hub.read_shopify_export(text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.shopify_settings(uuid,uuid,uuid,bigint,jsonb),
  hub.shopify_reconcile_children(uuid,uuid,uuid,bigint,text,text[],numeric,boolean),
  hub.shopify_missing_roots(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz),
  hub.receive_shopify_generation(uuid,text,text,uuid,text,text,jsonb),
  hub.retry_shopify_job(text,uuid,uuid),hub.configure_shopify_mapping(text,uuid,uuid,jsonb),hub.read_shopify_export(text,uuid,uuid) TO commerce_auth;
REVOKE EXECUTE ON FUNCTION hub.shopify_settings(uuid,uuid,uuid,bigint,jsonb),hub.shopify_reconcile_children(uuid,uuid,uuid,bigint,text,text[],numeric,boolean),hub.shopify_missing_roots(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz) FROM commerce_auth;
GRANT EXECUTE ON FUNCTION hub.shopify_settings(uuid,uuid,uuid,bigint,jsonb),hub.shopify_reconcile_children(uuid,uuid,uuid,bigint,text,text[],numeric,boolean),hub.shopify_missing_roots(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz) TO commerce_worker;

REVOKE EXECUTE ON FUNCTION hub.receive_shopify_shop_webhook(text,uuid,text,text,jsonb) FROM commerce_worker;
