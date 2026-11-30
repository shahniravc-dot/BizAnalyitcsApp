import pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { Config } from '../../config/src/index.js';
import type { ShopifyCredential } from '../../connectors/src/shopify/credentials.js';

export interface ShopifyJob {
  id: string;
  tenant: string;
  connection: string;
  kind: 'shopify.initialize' | 'shopify.sync' | 'shopify.webhook';
  generation: string | null;
  fence: number;
  attempts: number;
  progress: SyncProgress;
  settings: Record<string, unknown>;
  envelope: ShopifyCredential | null;
  store: { id: string; name: string; vertical: string; currency: string; timezone: string };
  receipt: {
    payload: Record<string, unknown>;
    topic: string;
    receivedAt: string;
    deliveryId: string;
  } | null;
  watermark: { watermark?: string } | null;
}
export interface SyncProgress {
  since?: string;
  until?: string;
  entity?: number;
  operation?: string;
  offset?: number;
  rows?: number;
  subscriptions?: number;
  metadata?: boolean;
  full?: boolean;
  quarantined?: number;
  entityQuarantined?: number;
  privacyPlan?: ShopifyCredential;
}
export class ShopifyLease {
  constructor(
    readonly db: pg.PoolClient,
    readonly job: ShopifyJob,
    private readonly worker: string,
  ) {}
  private args() {
    return [this.job.tenant, this.job.id, this.worker, this.job.fence];
  }
  async save(progress: SyncProgress) {
    await this.db.query('SELECT hub.save_shopify_progress($1,$2,$3,$4,$5)', [
      ...this.args(),
      JSON.stringify(progress),
    ]);
  }
  async entity(
    type: string,
    id: string,
    createdAt: string | null,
    deleted: string | null = null,
    metadata: Record<string, unknown> = {},
    sourceVersion = '0',
  ) {
    const result = await this.db.query<{
      state: { createdAt: string | null; deletedVersion: string | null };
    }>('SELECT hub.shopify_entity($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS state', [
      ...this.args(),
      type,
      id,
      createdAt,
      deleted,
      JSON.stringify(metadata),
      sourceVersion,
    ]);
    return result.rows[0]!.state;
  }

  async settings(values: Record<string, unknown>) {
    await this.db.query('SELECT hub.shopify_settings($1,$2,$3,$4,$5)', [
      ...this.args(),
      JSON.stringify(values),
    ]);
  }
  async reconcile(root: string, seen: string[], version: string, all = false) {
    const result = await this.db.query<{
      entity_type: string;
      external_id: string;
      created_at: string | null;
    }>('SELECT * FROM hub.shopify_reconcile_children($1,$2,$3,$4,$5,$6,$7,$8)', [
      ...this.args(),
      root,
      seen,
      version,
      all,
    ]);
    return result.rows;
  }
  async missing(type: string, seenAt: string, since: string | null = null) {
    const result = await this.db.query<{
      entity_type: string;
      external_id: string;
      created_at: string | null;
    }>('SELECT * FROM hub.shopify_missing_roots($1,$2,$3,$4,$5,$6,$7)', [
      ...this.args(),
      type,
      seenAt,
      since,
    ]);
    return result.rows;
  }
  async finish(done: boolean, wait = 1, error: string | null = null) {
    await this.db.query('SELECT hub.finish_shopify_job($1,$2,$3,$4,$5,$6,$7)', [
      ...this.args(),
      done,
      Math.ceil(wait),
      error,
    ]);
  }

  async privacy(action: string, values: unknown) {
    const result = await this.db.query<{ result: unknown }>(
      'SELECT hub.shopify_privacy_state($1,$2,$3,$4,$5,$6) AS result',
      [...this.args(), action, JSON.stringify(values)],
    );
    return result.rows[0]!.result;
  }
}
export class ShopifyWorkerRepository {
  readonly worker = randomUUID();
  readonly db: pg.Pool;
  constructor(config: Config) {
    this.db = new pg.Pool({
      connectionString: config.DATABASE_WORKER_URL,
      max: 3,
      connectionTimeoutMillis: 5000,
    });
  }
  async claim() {
    await this.db.query('SELECT hub.schedule_shopify_jobs()');
    const result = await this.db.query<{ job: ShopifyJob | null }>(
      'SELECT hub.claim_shopify_job($1) AS job',
      [this.worker],
    );
    return result.rows[0]!.job;
  }
  async transaction<T>(job: ShopifyJob, action: (lease: ShopifyLease) => Promise<T>): Promise<T> {
    const connection = await this.db.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT hub.assert_shopify_lease($1,$2,$3,$4)', [
        job.tenant,
        job.id,
        this.worker,
        job.fence,
      ]);
      const result = await action(new ShopifyLease(connection, job, this.worker));
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }
  async save(job: ShopifyJob, progress: SyncProgress) {
    await this.transaction(job, (lease) => lease.save(progress));
    job.progress = progress;
  }
  async finish(job: ShopifyJob, done: boolean, wait = 1, error: string | null = null) {
    await this.db.query('SELECT hub.finish_shopify_job($1,$2,$3,$4,$5,$6,$7)', [
      job.tenant,
      job.id,
      this.worker,
      job.fence,
      done,
      Math.ceil(wait),
      error,
    ]);
  }
  async close() {
    await this.db.end();
  }
}
