import pg from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import type { Config } from '../../config/src/index.js';
import type { Membership, Session, Store, StoreInput } from '../../contracts/src/index.js';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export interface Flow {
  verifier: string;
  nonce: string;
}
export interface Identity {
  issuer: string;
  subject: string;
  email: string;
  name: string;
}
export interface Repository {
  connections(session: Session, tenant: string): Promise<ConnectionSummary[]>;
  session(token: string): Promise<Session | null>;
  saveFlow(state: string, browser: string, flow: Flow): Promise<void>;
  consumeFlow(state: string, browser: string): Promise<Flow | null>;
  createSession(identity: Identity, ttlHours: number): Promise<string>;
  revokeSession(token: string): Promise<void>;
  memberships(session: Session): Promise<Membership[]>;
  createTenant(session: Session, name: string): Promise<string>;
  stores(session: Session, tenant: string): Promise<Store[]>;
  createStore(session: Session, tenant: string, input: StoreInput): Promise<Store>;
  ping(): Promise<void>;
  close(): Promise<void>;
}
export interface ConnectionSummary {
  id: string;
  store_id: string;
  store_name: string;
  provider: string;
  status: string;
  last_synced_at: string | null;
}
export class PostgresRepository implements Repository {
  readonly app: pg.Pool;
  readonly auth: pg.Pool;
  constructor(config: Config) {
    this.app = new pg.Pool({
      connectionString: config.DATABASE_URL,
      max: 10,
      connectionTimeoutMillis: 5000,
    });
    this.auth = new pg.Pool({
      connectionString: config.DATABASE_AUTH_URL,
      max: 5,
      connectionTimeoutMillis: 5000,
    });
  }
  async session(token: string): Promise<Session | null> {
    const result = await this.auth.query(
      `SELECT u.id AS "userId",u.email,u.display_name AS name,s.csrf_token AS "csrfToken",s.token_hash AS "sessionHash" FROM identity.sessions s JOIN identity.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()`,
      [hash(token)],
    );
    return result.rows[0] ?? null;
  }
  async saveFlow(state: string, browser: string, flow: Flow) {
    await this.auth.query('DELETE FROM identity.auth_flows WHERE expires_at<now()');
    await this.auth.query(
      `INSERT INTO identity.auth_flows(state_hash,browser_hash,verifier,nonce,expires_at) VALUES($1,$2,$3,$4,now()+interval '10 minutes')`,
      [hash(state), hash(browser), flow.verifier, flow.nonce],
    );
  }
  async consumeFlow(state: string, browser: string): Promise<Flow | null> {
    const result = await this.auth.query(
      'DELETE FROM identity.auth_flows WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING verifier,nonce',
      [hash(state), hash(browser)],
    );
    return result.rows[0] ?? null;
  }
  async createSession(identity: Identity, ttlHours: number) {
    const token = secret();
    const c = await this.auth.connect();
    try {
      await c.query('BEGIN');
      const user = await c.query(
        `INSERT INTO identity.users(issuer,subject,email,display_name) VALUES($1,$2,$3,$4) ON CONFLICT(issuer,subject) DO UPDATE SET email=excluded.email,display_name=excluded.display_name RETURNING id`,
        [identity.issuer, identity.subject, identity.email, identity.name],
      );
      await c.query(
        `INSERT INTO identity.sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+$4*interval '1 hour')`,
        [hash(token), user.rows[0].id, secret(), ttlHours],
      );
      await c.query('DELETE FROM identity.sessions WHERE expires_at<now()');
      await c.query('COMMIT');
      return token;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async revokeSession(token: string) {
    await this.auth.query('DELETE FROM identity.sessions WHERE token_hash=$1', [hash(token)]);
  }
  async memberships(s: Session): Promise<Membership[]> {
    return (await this.app.query('SELECT * FROM hub.my_memberships($1)', [s.sessionHash])).rows;
  }
  async createTenant(s: Session, name: string): Promise<string> {
    return (await this.app.query('SELECT hub.create_tenant($1,$2) AS id', [s.sessionHash, name]))
      .rows[0].id;
  }
  private async scoped<T>(
    s: Session,
    tenant: string,
    action: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await this.app.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        "SELECT set_config('app.session_hash',$1,true),set_config('app.tenant_id',$2,true)",
        [s.sessionHash, tenant],
      );
      const result = await action(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async stores(s: Session, tenant: string): Promise<Store[]> {
    return this.scoped(
      s,
      tenant,
      async (c) =>
        (
          await c.query(
            'SELECT id,tenant_id,name,vertical,timezone,currency,created_at FROM hub.stores ORDER BY created_at,id',
          )
        ).rows,
    );
  }
  async connections(s: Session, tenant: string): Promise<ConnectionSummary[]> {
    return this.scoped(
      s,
      tenant,
      async (c) =>
        (
          await c.query(`
      SELECT sc.id,sc.store_id,st.name AS store_name,sc.provider,sc.status,
        (SELECT max(r.finished_at) FROM hub.sync_runs r
          WHERE r.tenant_id=sc.tenant_id AND r.connection_id=sc.id
          AND r.status='succeeded') AS last_synced_at
      FROM hub.source_connections sc JOIN hub.stores st
        ON st.tenant_id=sc.tenant_id AND st.id=sc.store_id
      ORDER BY sc.created_at,sc.id
    `)
        ).rows,
    );
  }
  async createStore(s: Session, tenant: string, input: StoreInput): Promise<Store> {
    return this.scoped(s, tenant, async (c) => {
      const result = await c.query(
        'INSERT INTO hub.stores(tenant_id,name,vertical,timezone,currency) VALUES($1,$2,$3,$4,$5) RETURNING *',
        [tenant, input.name, input.vertical, input.timezone, input.currency],
      );
      await c.query(
        `INSERT INTO hub.audit_events(tenant_id,actor_id,action,entity_id) VALUES($1,$2,'store.created',$3)`,
        [tenant, s.userId, result.rows[0].id],
      );
      return result.rows[0];
    });
  }
  async ping() {
    await Promise.all([this.app.query('SELECT 1'), this.auth.query('SELECT 1')]);
  }
  async close() {
    await Promise.all([this.app.end(), this.auth.end()]);
  }
}
