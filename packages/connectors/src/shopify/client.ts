import { setTimeout as delay } from 'node:timers/promises';
import { shopDomain } from './security.js';

export const shopifyApiVersion = '2026-10';
export class ShopifyRequestError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryAfter = 30,
  ) {
    super(code);
  }
}
interface GraphqlResult<T> {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      throttleStatus?: { currentlyAvailable: number; restoreRate: number };
    };
  };
}
export interface BulkOperation {
  id: string;
  status: string;
  query: string;
  url: string | null;
  errorCode: string | null;
  objectCount: string;
  completedAt?: string | null;
}
export class ShopifyClient {
  constructor(
    private readonly shop: string,
    private readonly token: string,
  ) {
    shopDomain(shop);
  }
  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let wait = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (wait) await delay(wait * 1000);
      let response: Response;
      try {
        response = await fetch(
          'https://' + this.shop + '/admin/api/' + shopifyApiVersion + '/graphql.json',
          {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': this.token },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(30000),
          },
        );
      } catch {
        throw new ShopifyRequestError('shopify_network');
      }
      if (response.status === 401 || response.status === 403)
        throw new ShopifyRequestError('shopify_access_denied', 3600);
      if (response.status >= 500 && query.trim().startsWith('mutation'))
        throw new ShopifyRequestError('shopify_mutation_uncertain', 60);
      if (response.status === 429 || response.status >= 500) {
        const retry = response.headers.get('retry-after');
        const seconds =
          retry && /^\d+$/.test(retry)
            ? Number(retry)
            : Math.max(0, (Date.parse(retry ?? '') - Date.now()) / 1000);
        wait = Math.min(
          60,
          Math.max(Number.isFinite(seconds) ? seconds : 0, 2 ** attempt + Math.random()),
        );
        continue;
      }
      if (!response.ok) throw new ShopifyRequestError('shopify_http_' + response.status, 300);
      const body = (await response.json()) as GraphqlResult<T>;
      if (body.errors?.some((error) => error.extensions?.code === 'THROTTLED')) {
        const throttle = body.extensions?.cost?.throttleStatus;
        wait = throttle
          ? Math.min(
              60,
              Math.max(
                1,
                ((body.extensions?.cost?.requestedQueryCost ?? 100) - throttle.currentlyAvailable) /
                  Math.max(1, throttle.restoreRate),
              ),
            )
          : 2 ** attempt;
        continue;
      }
      if (body.errors?.length || !body.data) throw new ShopifyRequestError('shopify_graphql', 300);
      return body.data;
    }
    throw new ShopifyRequestError('shopify_throttled', Math.max(30, wait));
  }
  async ensureSubscription(topic: string, uri: string) {
    let after: string | null = null;
    const obsolete: string[] = [];
    let exists = false;
    const prefix = uri.slice(0, uri.lastIndexOf('/') + 1);
    do {
      const result: {
        webhookSubscriptions: {
          nodes: { id: string; topic: string; uri: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string };
        };
      } = await this.graphql(
        'query($after:String){webhookSubscriptions(first:100,after:$after){nodes{id topic uri} pageInfo{hasNextPage endCursor}}}',
        { after },
      );
      exists ||= result.webhookSubscriptions.nodes.some(
        (subscription) => subscription.topic === topic && subscription.uri === uri,
      );
      obsolete.push(
        ...result.webhookSubscriptions.nodes
          .filter(
            (subscription) =>
              subscription.topic === topic &&
              subscription.uri.startsWith(prefix) &&
              subscription.uri !== uri,
          )
          .map((subscription) => subscription.id),
      );
      after = result.webhookSubscriptions.pageInfo.hasNextPage
        ? result.webhookSubscriptions.pageInfo.endCursor
        : null;
    } while (after);
    for (const id of obsolete) {
      const removed = await this.graphql<{ webhookSubscriptionDelete: { userErrors: unknown[] } }>(
        'mutation($id:ID!){webhookSubscriptionDelete(id:$id){userErrors{field message}}}',
        { id },
      );
      if (removed.webhookSubscriptionDelete.userErrors.length)
        throw new ShopifyRequestError('shopify_subscription_cleanup');
    }
    if (exists) return;
    const created = await this.graphql<{ webhookSubscriptionCreate: { userErrors: unknown[] } }>(
      'mutation($topic:WebhookSubscriptionTopic!,$subscription:WebhookSubscriptionInput!){webhookSubscriptionCreate(topic:$topic,webhookSubscription:$subscription){userErrors{field message}}}',
      { topic, subscription: { uri, format: 'JSON' } },
    );
    if (created.webhookSubscriptionCreate.userErrors.length)
      throw new ShopifyRequestError('shopify_subscription', 300);
  }
  async recoverBulk(query: string): Promise<BulkOperation | null> {
    const result = await this.graphql<{ bulkOperations: { nodes: BulkOperation[] } }>(
      'query{bulkOperations(first:100,query:"operation_type:QUERY"){nodes{id status query url errorCode objectCount completedAt}}}',
    );
    return (
      result.bulkOperations.nodes.find(
        (operation) =>
          operation.query === query &&
          (['CREATED', 'RUNNING'].includes(operation.status) ||
            (operation.status === 'COMPLETED' &&
              operation.completedAt &&
              Date.now() - Date.parse(operation.completedAt) < 6 * 86400000)),
      ) ?? null
    );
  }
  async startBulk(query: string): Promise<BulkOperation> {
    const recovered = await this.recoverBulk(query);
    if (recovered) return recovered;
    const result = await this.graphql<{
      bulkOperationRunQuery: { bulkOperation: BulkOperation | null; userErrors: unknown[] };
    }>(
      'mutation($query:String!){bulkOperationRunQuery(query:$query,groupObjects:true){bulkOperation{id status query url errorCode objectCount completedAt} userErrors{field message}}}',
      { query },
    );
    if (
      !result.bulkOperationRunQuery.bulkOperation ||
      result.bulkOperationRunQuery.userErrors.length
    )
      throw new ShopifyRequestError('shopify_bulk_start', 60);
    return result.bulkOperationRunQuery.bulkOperation;
  }
  async bulk(id: string): Promise<BulkOperation> {
    const result = await this.graphql<{ node: BulkOperation | null }>(
      'query($id:ID!){node(id:$id){... on BulkOperation{id status query url errorCode objectCount completedAt}}}',
      { id },
    );
    if (!result.node) throw new ShopifyRequestError('shopify_bulk_missing');
    return result.node;
  }
}
export interface DownloadRow {
  value: unknown;
  offset: number;
  invalid?: string;
}
export async function* downloadBulk(urlValue: string, start: number): AsyncGenerator<DownloadRow> {
  const url = new URL(urlValue);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !(url.hostname === 'storage.googleapis.com' || url.hostname.endsWith('.storage.googleapis.com'))
  )
    throw new ShopifyRequestError('shopify_bulk_destination', 3600);
  const response = await fetch(url, {
    headers: start ? { Range: 'bytes=' + start + '-' } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
  });
  if (response.status === 416) return;
  if ([403, 404, 410].includes(response.status))
    throw new ShopifyRequestError('shopify_bulk_expired', 60);
  if (!response.ok || !response.body) throw new ShopifyRequestError('shopify_bulk_download');
  if (
    response.status === 206 &&
    !response.headers.get('content-range')?.startsWith('bytes ' + start + '-')
  )
    throw new ShopifyRequestError('shopify_bulk_range');
  const reader = response.body.getReader();
  let skip = response.status === 206 ? 0 : start;
  let offset = start;
  let pending = Buffer.alloc(0);
  let oversized = false;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      let chunk = Buffer.from(result.value);
      if (skip) {
        const length = Math.min(skip, chunk.length);
        chunk = chunk.subarray(length);
        skip -= length;
        if (!chunk.length) continue;
      }
      pending = Buffer.concat([pending, chunk]);
      let newline: number;
      while ((newline = pending.indexOf(10)) >= 0) {
        const line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        offset += newline + 1;
        if (oversized || line.length > 4 * 1024 * 1024) {
          yield { value: null, offset, invalid: 'bulk_row_too_large' };
          oversized = false;
        } else if (line.length) {
          try {
            yield { value: JSON.parse(line.toString('utf8')), offset };
          } catch {
            yield { value: line.toString('utf8'), offset, invalid: 'bulk_invalid_json' };
          }
        }
      }
      if (pending.length > 4 * 1024 * 1024) {
        offset += pending.length;
        pending = Buffer.alloc(0);
        oversized = true;
      }
    }
    if (skip) throw new ShopifyRequestError('shopify_bulk_truncated');
    if (pending.length || oversized) {
      offset += pending.length;
      if (oversized) yield { value: null, offset, invalid: 'bulk_row_too_large' };
      else {
        try {
          yield { value: JSON.parse(pending.toString('utf8')), offset };
        } catch {
          yield { value: pending.toString('utf8'), offset, invalid: 'bulk_invalid_json' };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
