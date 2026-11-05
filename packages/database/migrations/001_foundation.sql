CREATE SCHEMA IF NOT EXISTS identity;
CREATE SCHEMA IF NOT EXISTS hub;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA identity, hub FROM PUBLIC;
GRANT USAGE ON SCHEMA identity TO commerce_auth;
GRANT USAGE ON SCHEMA hub TO commerce_app;

CREATE TABLE identity.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL, subject text NOT NULL,
  email text NOT NULL, display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(issuer,subject)
);
CREATE TABLE identity.sessions (
  token_hash text PRIMARY KEY CHECK(length(token_hash)=64),
  user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  csrf_token text NOT NULL, expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expiry_idx ON identity.sessions(expires_at);
CREATE TABLE identity.auth_flows (
  state_hash text PRIMARY KEY, browser_hash text NOT NULL,
  verifier text NOT NULL, nonce text NOT NULL, expires_at timestamptz NOT NULL
);

CREATE TABLE hub.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK(length(name) BETWEEN 2 AND 100),
  ai_budget_cents integer NOT NULL DEFAULT 2000 CHECK(ai_budget_cents>=0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE hub.memberships (
  tenant_id uuid NOT NULL REFERENCES hub.tenants(id),
  user_id uuid NOT NULL REFERENCES identity.users(id),
  role text NOT NULL CHECK(role IN ('owner','admin','analyst','read-only')),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,user_id)
);
CREATE INDEX memberships_user_idx ON hub.memberships(user_id);
CREATE TABLE hub.stores (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES hub.tenants(id),
  name text NOT NULL CHECK(length(name) BETWEEN 2 AND 100),
  vertical text NOT NULL CHECK(vertical IN ('home-art','fashion','beauty','food','jewelry')),
  timezone text NOT NULL, currency char(3) NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);
CREATE TABLE hub.source_connections (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES hub.tenants(id),
  store_id uuid NOT NULL, provider text NOT NULL,
  status text NOT NULL DEFAULT 'not_connected' CHECK(status IN ('not_connected','connected','syncing','error','paused')),
  credential_envelope jsonb, settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,store_id) REFERENCES hub.stores(tenant_id,id)
);
CREATE TABLE hub.sync_runs (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES hub.tenants(id), connection_id uuid NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','running','succeeded','failed','dead_letter')),
  rows_synced bigint NOT NULL DEFAULT 0, error_code text,
  started_at timestamptz, finished_at timestamptz, PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
CREATE TABLE hub.sync_checkpoints (
  tenant_id uuid NOT NULL, connection_id uuid NOT NULL, object_type text NOT NULL,
  cursor jsonb NOT NULL DEFAULT '{}', fence bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,connection_id,object_type), FOREIGN KEY(tenant_id,connection_id) REFERENCES hub.source_connections(tenant_id,id)
);
CREATE TABLE hub.jobs (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES hub.tenants(id),
  kind text NOT NULL, payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed','dead_letter')),
  attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);
CREATE TABLE hub.outbox (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, job_id uuid NOT NULL,
  dispatched_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,job_id) REFERENCES hub.jobs(tenant_id,id)
);
CREATE TABLE hub.audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES hub.tenants(id),
  actor_id uuid REFERENCES identity.users(id), action text NOT NULL, entity_id uuid,
  details jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id)
);

-- These SECURITY DEFINER functions are owned by the migration administrator.
-- They have fixed search paths and only return data for a valid opaque session.
CREATE FUNCTION hub.session_user() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,identity AS $$
  SELECT user_id FROM identity.sessions
  WHERE token_hash=current_setting('app.session_hash',true) AND expires_at>now()
$$;
CREATE FUNCTION hub.member_role(target uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,hub AS $$
  SELECT role FROM hub.memberships WHERE tenant_id=target AND user_id=hub.session_user()
$$;
CREATE FUNCTION hub.tenant_scope(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,hub AS $$
  SELECT target::text=current_setting('app.tenant_id',true) AND hub.member_role(target) IS NOT NULL
$$;
CREATE FUNCTION hub.my_memberships(session_hash text)
RETURNS TABLE(tenant_id uuid,name text,role text) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,identity,hub AS $$
  SELECT m.tenant_id,t.name,m.role FROM identity.sessions s
  JOIN hub.memberships m ON m.user_id=s.user_id JOIN hub.tenants t ON t.id=m.tenant_id
  WHERE s.token_hash=session_hash AND s.expires_at>now() ORDER BY t.created_at,t.id
$$;
CREATE FUNCTION hub.create_tenant(session_hash text, tenant_name text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity,hub AS $$
DECLARE actor uuid; result uuid;
BEGIN
  SELECT user_id INTO actor FROM identity.sessions WHERE token_hash=session_hash AND expires_at>now();
  IF actor IS NULL THEN RAISE EXCEPTION 'Invalid session' USING ERRCODE='42501'; END IF;
  IF length(trim(tenant_name)) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'Invalid name'; END IF;
  -- Serialize onboarding per identity so the quota cannot be raced.
  PERFORM 1 FROM identity.users WHERE id=actor FOR UPDATE;
  IF (SELECT count(*) FROM hub.memberships WHERE user_id=actor AND role='owner')>=10 THEN
    RAISE EXCEPTION 'Organization limit reached' USING ERRCODE='23514';
  END IF;
  INSERT INTO hub.tenants(name) VALUES(trim(tenant_name)) RETURNING id INTO result;
  INSERT INTO hub.memberships VALUES(result,actor,'owner',now());
  INSERT INTO hub.audit_events(tenant_id,actor_id,action,entity_id) VALUES(result,actor,'tenant.created',result);
  RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA hub FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA hub TO commerce_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA identity TO commerce_auth;
GRANT SELECT ON ALL TABLES IN SCHEMA hub TO commerce_app;
GRANT INSERT,UPDATE ON hub.stores TO commerce_app;
GRANT INSERT ON hub.audit_events TO commerce_app;

ALTER TABLE hub.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON hub.tenants FOR SELECT USING(hub.tenant_scope(id));
ALTER TABLE hub.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_read ON hub.memberships FOR SELECT USING(hub.tenant_scope(tenant_id));
ALTER TABLE hub.stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.stores FORCE ROW LEVEL SECURITY;
CREATE POLICY store_read ON hub.stores FOR SELECT USING(hub.tenant_scope(tenant_id));
CREATE POLICY store_insert ON hub.stores FOR INSERT WITH CHECK(hub.tenant_scope(tenant_id) AND hub.member_role(tenant_id) IN ('owner','admin'));
CREATE POLICY store_update ON hub.stores FOR UPDATE USING(hub.tenant_scope(tenant_id) AND hub.member_role(tenant_id) IN ('owner','admin'))
WITH CHECK(hub.tenant_scope(tenant_id) AND hub.member_role(tenant_id) IN ('owner','admin'));
ALTER TABLE hub.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON hub.audit_events FOR SELECT USING(hub.tenant_scope(tenant_id) AND hub.member_role(tenant_id) IN ('owner','admin'));
CREATE POLICY audit_insert ON hub.audit_events FOR INSERT WITH CHECK(hub.tenant_scope(tenant_id) AND actor_id=hub.session_user());
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['source_connections','sync_runs','sync_checkpoints','jobs','outbox'] LOOP
    EXECUTE format('ALTER TABLE hub.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE hub.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY scoped_read ON hub.%I FOR SELECT USING(hub.tenant_scope(tenant_id))',t);
  END LOOP;
END $$;
