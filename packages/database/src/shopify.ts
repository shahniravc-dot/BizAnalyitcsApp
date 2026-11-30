import type pg from 'pg';
import type { AttributeMapping } from '../../connectors/src/shopify/mapping.js';
import { createHash } from 'node:crypto';
import type { Session } from '../../contracts/src/index.js';
import type { ShopifyCredential } from '../../connectors/src/shopify/credentials.js';

export interface ShopifyFlow {
  tenant_id: string;
  connection_id: string;
  shop: string;
}
export interface ShopifyWebhook {
  connection?: string;
  generation?: string;
  shop: string;
  delivery: string;
  topic: string;
  bodyHash: string;
  payload: Record<string, unknown>;
}
export type WebhookReceipt = 'accepted' | 'duplicate' | 'unknown_connection' | 'conflict';
export interface ShopifyRepository {
  begin(
    session: Session,
    tenant: string,
    store: string,
    shop: string,
    state: string,
  ): Promise<void>;
  consume(session: Session, state: string): Promise<ShopifyFlow | null>;
  finish(
    session: Session,
    state: string,
    envelope: ShopifyCredential,
    scopes: string[],
  ): Promise<string>;
  receive(webhook: ShopifyWebhook): Promise<WebhookReceipt>;
  retry(session: Session, tenant: string, job: string): Promise<void>;
  mapping(
    session: Session,
    tenant: string,
    connection: string,
    mapping: Record<string, AttributeMapping>,
  ): Promise<void>;
  privacyExport(
    session: Session,
    tenant: string,
    delivery: string,
  ): Promise<{ connection: string; envelope: ShopifyCredential } | null>;
}
const stateHash = (state: string) => createHash('sha256').update(state).digest('hex');
export class PostgresShopifyRepository implements ShopifyRepository {
  constructor(private readonly db: pg.Pool) {}
  async begin(session: Session, tenant: string, store: string, shop: string, state: string) {
    await this.db.query('SELECT hub.begin_shopify_flow($1,$2,$3,$4,$5)', [
      session.sessionHash,
      tenant,
      store,
      shop,
      stateHash(state),
    ]);
  }
  async consume(session: Session, state: string): Promise<ShopifyFlow | null> {
    const result = await this.db.query<ShopifyFlow>(
      'SELECT * FROM hub.consume_shopify_flow($1,$2)',
      [session.sessionHash, stateHash(state)],
    );
    return result.rows[0] ?? null;
  }
  async finish(session: Session, state: string, envelope: ShopifyCredential, scopes: string[]) {
    const result = await this.db.query<{ id: string }>(
      'SELECT hub.finish_shopify_flow($1,$2,$3,$4) AS id',
      [session.sessionHash, stateHash(state), JSON.stringify(envelope), scopes],
    );
    return result.rows[0]!.id;
  }
  async receive(webhook: ShopifyWebhook): Promise<WebhookReceipt> {
    const shared = [
      webhook.shop,
      webhook.delivery,
      webhook.topic,
      webhook.bodyHash,
      JSON.stringify(webhook.payload),
    ];
    const result = webhook.connection
      ? await this.db.query<{ receipt: WebhookReceipt }>(
          'SELECT hub.receive_shopify_generation($1,$2,$3,$4,$5,$6,$7) AS receipt',
          [webhook.connection, webhook.generation, ...shared],
        )
      : await this.db.query<{ receipt: WebhookReceipt }>(
          'SELECT hub.receive_shopify_shop_webhook($1,$2,$3,$4,$5) AS receipt',
          shared,
        );
    return result.rows[0]!.receipt;
  }
  async retry(session: Session, tenant: string, job: string) {
    await this.db.query('SELECT hub.retry_shopify_job($1,$2,$3)', [
      session.sessionHash,
      tenant,
      job,
    ]);
  }
  async mapping(
    session: Session,
    tenant: string,
    connection: string,
    mapping: Record<string, AttributeMapping>,
  ) {
    await this.db.query('SELECT hub.configure_shopify_mapping($1,$2,$3,$4)', [
      session.sessionHash,
      tenant,
      connection,
      JSON.stringify(mapping),
    ]);
  }
  async privacyExport(session: Session, tenant: string, delivery: string) {
    const result = await this.db.query<{
      value: { connection: string; envelope: ShopifyCredential } | null;
    }>('SELECT hub.read_shopify_export($1,$2,$3) AS value', [
      session.sessionHash,
      tenant,
      delivery,
    ]);
    return result.rows[0]!.value;
  }
}
