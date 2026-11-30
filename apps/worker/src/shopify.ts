import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../../../packages/config/src/index.js';
import { ShopifyWorkerRepository } from '../../../packages/database/src/shopify-worker.js';
import type { ShopifyJob, SyncProgress } from '../../../packages/database/src/shopify-worker.js';
import {
  credentialProviderAvailable,
  openCredential,
  sealCredential,
} from '../../../packages/connectors/src/shopify/credentials.js';
import {
  ShopifyClient,
  ShopifyRequestError,
  downloadBulk,
} from '../../../packages/connectors/src/shopify/client.js';
import {
  bulkQuery,
  subscriptionTopics,
  syncEntities,
} from '../../../packages/connectors/src/shopify/queries.js';
import { ShopifyWarehouse } from '../../../packages/connectors/src/shopify/warehouse.js';
import { digest, object, text } from '../../../packages/connectors/src/shopify/mapping.js';
import type { SourceContext } from '../../../packages/connectors/src/shopify/mapping.js';

function gid(type: string, value: unknown): string {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value);
  if (id.startsWith('gid://shopify/' + type + '/')) return id;
  if (!/^\d+$/.test(id)) throw new Error('invalid_shopify_id');
  return 'gid://shopify/' + type + '/' + id;
}
export function startShopifyWorker(config: Config) {
  if (!config.SHOPIFY_SYNC_ENABLED) return { close: async () => {} };
  if (
    !credentialProviderAvailable(config) ||
    !config.DATABASE_WORKER_URL ||
    !config.PUBLIC_ORIGIN.startsWith('https://')
  )
    throw new Error(
      'Shopify worker requires its database identity, credential provider and HTTPS origin',
    );
  const repository = new ShopifyWorkerRepository(config);
  const warehouse = new ShopifyWarehouse(config);
  const abort = new AbortController();
  function context(job: ShopifyJob): SourceContext {
    return {
      tenant: job.tenant,
      store: job.store.id,
      connection: job.connection,
      vertical: job.store.vertical,
      currency:
        typeof job.settings.sourceCurrency === 'string'
          ? job.settings.sourceCurrency
          : job.store.currency,
      timezone:
        typeof job.settings.sourceTimezone === 'string'
          ? job.settings.sourceTimezone
          : job.store.timezone,
      snapshot: job.progress.until ?? job.receipt?.receivedAt ?? new Date().toISOString(),
      mappingChangedAt:
        typeof job.settings.mappingChangedAt === 'string'
          ? job.settings.mappingChangedAt
          : undefined,
      mappingVersion:
        typeof job.settings.mappingVersion === 'number' ? job.settings.mappingVersion : 1,
      mappings: (job.settings.verticalMappings ?? {}) as SourceContext['mappings'],
    };
  }
  async function initialize(job: ShopifyJob, client: ShopifyClient) {
    const progress = { ...job.progress };
    if (!progress.metadata) {
      const data = await client.graphql<{
        shop: { currencyCode: string; ianaTimezone: string };
        currentAppInstallation: { accessScopes: { handle: string }[] };
      }>('query{shop{currencyCode ianaTimezone} currentAppInstallation{accessScopes{handle}}}');
      const scopes = data.currentAppInstallation.accessScopes.map((scope) => scope.handle);
      await repository.transaction(job, async (lease) => {
        await lease.settings({
          sourceCurrency: data.shop.currencyCode,
          sourceTimezone: data.shop.ianaTimezone,
          grantedScopes: scopes,
          historyAccess: scopes.includes('read_all_orders') ? 'all_orders' : 'last_60_days',
        });
        await lease.save({ ...progress, metadata: true });
      });
      progress.metadata = true;
    }
    const generation = text(job.settings.webhookGeneration);
    const uri = config.PUBLIC_ORIGIN + '/api/webhooks/shopify/' + job.connection + '/' + generation;
    for (let index = progress.subscriptions ?? 0; index < subscriptionTopics.length; index++) {
      if (abort.signal.aborted) return false;
      await client.ensureSubscription(subscriptionTopics[index]!, uri);
      progress.subscriptions = index + 1;
      await repository.save(job, progress);
    }
    return true;
  }
  async function synchronize(job: ShopifyJob, client: ShopifyClient) {
    let progress: SyncProgress = { ...job.progress };
    if (!progress.until) {
      const until = new Date();
      const full =
        !job.watermark?.watermark ||
        !job.settings.lastFullSyncAt ||
        Date.now() - Date.parse(String(job.settings.lastFullSyncAt)) > 24 * 60 * 60 * 1000;
      const start = new Date(until);
      if (full) {
        if (job.settings.historyAccess === 'all_orders')
          start.setUTCFullYear(start.getUTCFullYear() - 1);
        else start.setUTCDate(start.getUTCDate() - 60);
      } else start.setTime(Date.parse(job.watermark!.watermark!) - 10 * 60 * 1000);
      progress = {
        since: start.toISOString(),
        until: until.toISOString(),
        entity: 0,
        offset: 0,
        rows: 0,
        full,
        quarantined: 0,
        entityQuarantined: 0,
      };
      await repository.save(job, progress);
    }
    const index = progress.entity ?? 0;
    if (index >= syncEntities.length) return true;
    const entity = syncEntities[index]!;
    if (!progress.operation) {
      const operation = await client.startBulk(
        bulkQuery(
          entity,
          progress.since!,
          progress.until!,
          job.id,
          Boolean(progress.full),
          context(job),
        ),
      );
      progress.operation = operation.id;
      await repository.save(job, progress);
      return false;
    }
    const operation = await client.bulk(progress.operation);
    if (['CREATED', 'RUNNING', 'CANCELING'].includes(operation.status)) return false;
    if (operation.status !== 'COMPLETED') {
      await repository.save(job, { ...progress, operation: undefined, offset: 0 });
      throw new ShopifyRequestError('shopify_bulk_' + operation.status.toLowerCase(), 300);
    }
    if (!operation.url && Number(operation.objectCount) > 0) {
      await repository.save(job, { ...progress, operation: undefined, offset: 0 });
      throw new ShopifyRequestError('shopify_bulk_expired', 60);
    }
    let count = 0;
    if (operation.url) {
      try {
        for await (const row of downloadBulk(operation.url, progress.offset ?? 0)) {
          if (abort.signal.aborted) return false;
          let accepted = true;
          const next = { ...progress, offset: row.offset, rows: (progress.rows ?? 0) + 1 };
          await repository.transaction(job, async (lease) => {
            accepted = await warehouse.ingest(
              row.invalid
                ? { bulkOperation: progress.operation, offset: row.offset, source: row.value }
                : row.value,
              context(job),
              lease,
              row.invalid,
            );
            if (!accepted) {
              next.quarantined = (progress.quarantined ?? 0) + 1;
              next.entityQuarantined = (progress.entityQuarantined ?? 0) + 1;
            }
            await lease.save(next);
          });
          progress = next;
          job.progress = progress;
          if (++count >= 100) return false;
        }
      } catch (error) {
        if (error instanceof ShopifyRequestError && error.code === 'shopify_bulk_expired')
          await repository.save(job, { ...progress, operation: undefined, offset: 0 });
        throw error;
      }
    }
    if (progress.full && !(progress.entityQuarantined ?? 0)) {
      const rootTypes: Record<string, string> = {
        products: 'product',
        customers: 'customer',
        orders: 'order',
        inventory: 'inventory_item',
        locations: 'location',
        collections: 'collection',
      };
      const type = rootTypes[entity];
      if (type)
        await repository.transaction(job, async (lease) => {
          for (const missing of await lease.missing(
            type,
            progress.until!,
            entity === 'orders' ? progress.since! : null,
          ))
            await warehouse.remove(
              missing.entity_type,
              missing.external_id,
              progress.until!,
              context(job),
              lease,
            );
        });
    }
    progress = {
      ...progress,
      entity: index + 1,
      operation: undefined,
      offset: 0,
      entityQuarantined: 0,
    };
    await repository.save(job, progress);
    return index + 1 >= syncEntities.length;
  }
  async function webhook(job: ShopifyJob): Promise<'finished' | 'done'> {
    if (!job.receipt) throw new Error('missing_webhook_receipt');
    const { topic, payload, receivedAt } = job.receipt;
    if (
      job.generation &&
      job.generation !== job.settings.webhookGeneration &&
      !['shop/redact', 'customers/redact', 'customers/data_request'].includes(topic)
    )
      return 'done';
    const source = context(job);
    if (topic === 'customers/data_request') {
      const customer = gid('Customer', object(payload.customer).id);
      const orderIds = Array.isArray(payload.orders_requested)
        ? payload.orders_requested.map((id) => gid('Order', id))
        : [];
      await repository.transaction(job, async (lease) => {
        const records = await warehouse.exportCustomer(source, customer, orderIds);
        const envelope = await sealCredential(
          config,
          JSON.stringify({
            requestedAt: receivedAt,
            requestId: object(payload.data_request).id,
            customer,
            records,
          }),
          job.tenant,
          job.connection,
        );
        await lease.privacy('export', envelope);
        await lease.finish(true);
      });
      return 'finished';
    }
    if (topic === 'shop/redact' || topic === 'customers/redact' || topic === 'customers/delete') {
      const customer =
        topic === 'shop/redact'
          ? null
          : gid(
              'Customer',
              topic === 'customers/delete' ? payload.id : object(payload.customer).id,
            );
      const requested = Array.isArray(payload.orders_to_redact)
        ? payload.orders_to_redact.map((id) => gid('Order', id))
        : [];
      if (!job.progress.privacyPlan) {
        await repository.transaction(job, async (lease) => {
          const plan = await warehouse.planRedaction(source, customer, requested);
          const encrypted = await sealCredential(
            config,
            JSON.stringify(plan),
            job.tenant,
            job.connection,
          );
          const progress = { ...job.progress, privacyPlan: encrypted };
          if (customer) await lease.privacy('suppress', [customer, ...plan.orders].map(digest));
          await lease.save(progress);
          job.progress = progress;
        });
      }
      const plaintext = await openCredential(
        config,
        job.progress.privacyPlan!,
        job.tenant,
        job.connection,
      );
      const plan = z
        .object({
          customer: z.string().nullable(),
          orders: z.array(z.string()),
          refunds: z.array(z.string()),
          fulfillments: z.array(z.string()),
          discounts: z.array(z.string()),
        })
        .strict()
        .parse(JSON.parse(plaintext));
      await repository.transaction(job, async (lease) => {
        await warehouse.redact(source, plan);
        await lease.privacy('redact_receipts', {
          all: !plan.customer,
          customerId: plan.customer?.split('/').at(-1),
          customerGid: plan.customer,
          orderIds: plan.orders,
        });
        await lease.save({});
        await lease.finish(true);
      });
      return 'finished';
    }
    if (topic === 'app/uninstalled') {
      await repository.transaction(job, async (lease) => {
        await lease.settings({ initialized: false, uninstalledAt: receivedAt });
        await lease.finish(true);
      });
      return 'finished';
    }
    if (
      ['orders/delete', 'products/delete', 'collections/delete', 'inventory_items/delete'].includes(
        topic,
      )
    ) {
      const types: Record<string, [string, string]> = {
        'orders/delete': ['order', 'Order'],
        'products/delete': ['product', 'Product'],
        'collections/delete': ['collection', 'Collection'],
        'inventory_items/delete': ['inventory_item', 'InventoryItem'],
      };
      const [type, resource] = types[topic]!;
      const id = gid(resource, payload.id);
      await repository.transaction(job, (lease) =>
        warehouse.remove(type, id, receivedAt, source, lease),
      );
    } else {
      await repository.transaction(job, (lease) =>
        lease.settings({
          nextSyncAt: new Date().toISOString(),
          syncRequestedAt: new Date().toISOString(),
        }),
      );
    }
    return 'done';
  }
  async function run() {
    while (!abort.signal.aborted) {
      let job: ShopifyJob | null = null;
      try {
        job = await repository.claim();
        if (!job) {
          await delay(2000, undefined, { signal: abort.signal });
          continue;
        }
        let done = false;
        if (job.kind === 'shopify.webhook') {
          const outcome = await webhook(job);
          if (outcome === 'finished') continue;
          done = true;
        } else {
          if (!job.envelope) throw new ShopifyRequestError('shopify_credential_missing', 3600);
          const token = await openCredential(config, job.envelope, job.tenant, job.connection);
          const client = new ShopifyClient(text(job.settings.shop), token);
          done =
            job.kind === 'shopify.initialize'
              ? await initialize(job, client)
              : await synchronize(job, client);
        }
        await repository.finish(job, done, done ? 1 : 10);
      } catch (error) {
        if (abort.signal.aborted) break;
        const code = error instanceof ShopifyRequestError ? error.code : 'shopify_job_failed';
        console.error(JSON.stringify({ event: 'shopify.job.failed', jobId: job?.id, code }));
        if (job) {
          const wait =
            error instanceof ShopifyRequestError
              ? error.retryAfter
              : Math.min(3600, 2 ** (job.attempts + 1) * 5 + Math.random() * 5);
          await repository.finish(job, false, wait, code).catch(() => {});
        } else await delay(5000, undefined, { signal: abort.signal }).catch(() => {});
      }
    }
  }
  const running = run();
  return {
    async close() {
      abort.abort();
      await running;
      await repository.close();
    },
  };
}
