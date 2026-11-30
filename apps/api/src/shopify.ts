import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Session } from '../../../packages/contracts/src/index.js';
import { uuid } from '../../../packages/contracts/src/index.js';
import type { Config } from '../../../packages/config/src/index.js';
import type { ShopifyRepository } from '../../../packages/database/src/shopify.js';
import { createShopifyAuth, shopifyScopes } from '../../../packages/connectors/src/shopify/auth.js';
import { shopDomain, verifyWebhook } from '../../../packages/connectors/src/shopify/security.js';
import {
  sealCredential,
  openCredential,
} from '../../../packages/connectors/src/shopify/credentials.js';

const canonicalShop = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/i,
    'Use a canonical .myshopify.com domain',
  )
  .transform(shopDomain);
const privacyTopics = new Set(['customers/data_request', 'customers/redact', 'shop/redact']);
const topics = new Set([
  'orders/create',
  'orders/updated',
  'orders/cancelled',
  'orders/delete',
  'products/create',
  'products/update',
  'products/delete',
  'customers/create',
  'customers/update',
  'customers/delete',
  'refunds/create',
  'inventory_levels/update',
  'inventory_levels/connect',
  'inventory_levels/disconnect',
  'inventory_items/update',
  'inventory_items/delete',
  'collections/create',
  'collections/update',
  'collections/delete',
  'app/uninstalled',
  ...privacyTopics,
]);
interface ShopifyAccess {
  session(request: FastifyRequest): Promise<Session>;
  scope(request: FastifyRequest, write: boolean): Promise<{ s: Session; tenant: string }>;
}
export async function registerShopify(
  app: FastifyInstance,
  config: Config,
  repository: ShopifyRepository | undefined,
  access: ShopifyAccess,
) {
  const auth = createShopifyAuth(config);
  function webRequest(request: FastifyRequest) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (typeof value === 'string') headers.set(name, value);
    return new Request(new URL(request.raw.url!, config.PUBLIC_ORIGIN), { headers });
  }
  app.get('/api/shopify/configuration', async (request) => {
    await access.session(request);
    return {
      available: !!auth && !!repository,
      requestedScopes: auth?.requestedScopes ?? shopifyScopes,
    };
  });
  app.post('/api/tenants/:tenant/stores/:store/shopify/authorize', async (request, reply) => {
    const { s, tenant } = await access.scope(request, true);
    if (!auth || !repository)
      return reply.code(503).send({
        error: 'Shopify app configuration, credentials and an HTTPS origin are required.',
      });
    const store = uuid.parse((request.params as { store: string }).store);
    const input = z.object({ shop: canonicalShop }).strict().parse(request.body);
    const started = await auth.begin(input.shop, webRequest(request));
    await repository.begin(s, tenant, store, input.shop, started.state);
    reply.header('Set-Cookie', started.cookies);
    return { url: started.url };
  });
  app.get('/api/shopify/callback', async (request, reply) => {
    if (!auth || !repository)
      return reply.code(503).send({ error: 'Shopify authorization is unavailable.' });
    const s = await access.session(request);
    const query = z
      .object({ state: z.string().min(1).max(200), shop: canonicalShop })
      .passthrough()
      .parse(request.query);
    const flow = await repository.consume(s, query.state);
    if (!flow || flow.shop !== query.shop)
      return reply.code(400).send({ error: 'Shopify authorization expired or was already used.' });
    let authorized;
    try {
      authorized = await auth.complete(webRequest(request));
    } catch {
      return reply
        .code(401)
        .send({ error: 'Shopify authorization could not be verified. Start again.' });
    }
    if (authorized.shop !== flow.shop)
      return reply
        .code(401)
        .send({ error: 'Shopify shop did not match the authorization request.' });
    const envelope = await sealCredential(
      config,
      authorized.token,
      flow.tenant_id,
      flow.connection_id,
    );
    await repository.finish(s, query.state, envelope, authorized.scopes);
    reply.header('Set-Cookie', authorized.cookies);
    return reply.redirect('/#integrations');
  });
  app.post('/api/tenants/:tenant/shopify/jobs/:job/retry', async (request, reply) => {
    const { s, tenant } = await access.scope(request, true);
    if (!repository) return reply.code(503).send({ error: 'Shopify is unavailable.' });
    await repository.retry(s, tenant, uuid.parse((request.params as { job: string }).job));
    return { queued: true };
  });
  app.post('/api/tenants/:tenant/shopify/:connection/mapping', async (request, reply) => {
    const { s, tenant } = await access.scope(request, true);
    if (!repository) return reply.code(503).send({ error: 'Shopify is unavailable.' });
    const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
    const mapping = z
      .record(
        identifier,
        z
          .object({
            namespace: identifier,
            key: identifier,
            entity: z.enum(['product', 'variant', 'order', 'customer']).optional(),
          })
          .strict(),
      )
      .parse(request.body);
    await repository.mapping(
      s,
      tenant,
      uuid.parse((request.params as { connection: string }).connection),
      mapping,
    );
    return { saved: true };
  });
  app.get('/api/tenants/:tenant/shopify/privacy/:delivery', async (request, reply) => {
    const { s, tenant } = await access.scope(request, false);
    const delivery = uuid.parse((request.params as { delivery: string }).delivery);
    const saved = await repository?.privacyExport(s, tenant, delivery);
    if (!saved) return reply.code(404).send({ error: 'Privacy export not found or expired.' });
    const value = await openCredential(config, saved.envelope, tenant, saved.connection);
    reply.header(
      'Content-Disposition',
      'attachment; filename="shopify-privacy-' + delivery + '.json"',
    );
    return reply.type('application/json').send(value);
  });
  await app.register(async (webhooks) => {
    webhooks.removeContentTypeParser('application/json');
    webhooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => done(null, body),
    );
    const receive = async (request: FastifyRequest, reply: FastifyReply) => {
      if (!config.SHOPIFY_CLIENT_SECRET || !repository)
        return reply.code(503).send({ error: 'Shopify webhooks are unavailable.' });
      const signature = request.headers['x-shopify-hmac-sha256'];
      if (
        !Buffer.isBuffer(request.body) ||
        typeof signature !== 'string' ||
        !(
          verifyWebhook(request.body, signature, config.SHOPIFY_CLIENT_SECRET) ||
          (config.SHOPIFY_PREVIOUS_CLIENT_SECRET &&
            verifyWebhook(request.body, signature, config.SHOPIFY_PREVIOUS_CLIENT_SECRET))
        )
      )
        return reply.code(401).send({ error: 'Webhook signature could not be verified.' });
      const params = request.params as { connection?: string; generation?: string };
      const connection = params.connection ? uuid.parse(params.connection) : undefined;
      const generation = params.generation ? uuid.parse(params.generation) : undefined;
      const delivery = uuid.parse(request.headers['x-shopify-webhook-id']);
      const shop = canonicalShop.parse(request.headers['x-shopify-shop-domain']);
      const topic = z
        .string()
        .refine((value) => topics.has(value), 'Unsupported Shopify topic')
        .parse(request.headers['x-shopify-topic']);
      if (!connection && !privacyTopics.has(topic))
        return reply.code(400).send({ error: 'Use the registered connection webhook address.' });
      let payload: unknown;
      try {
        payload = JSON.parse(
          request.body.toString('utf8'),
          (_key, value, context?: { source?: string }) =>
            typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
              ? (context?.source ?? String(value))
              : value,
        );
      } catch {
        return reply.code(400).send({ error: 'Invalid webhook JSON.' });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return reply.code(400).send({ error: 'Webhook body must be an object.' });
      const receipt = await repository.receive({
        connection,
        generation,
        shop,
        delivery,
        topic,
        bodyHash: createHash('sha256').update(request.body).digest('hex'),
        payload: payload as Record<string, unknown>,
      });
      if (receipt === 'unknown_connection')
        return reply.code(404).send({ error: 'Shopify connection not found.' });
      if (receipt === 'conflict')
        return reply.code(409).send({ error: 'Webhook delivery conflicts with a saved receipt.' });
      return { received: true, duplicate: receipt === 'duplicate' };
    };
    webhooks.post(
      '/api/webhooks/shopify/:connection/:generation',
      { bodyLimit: 2 * 1024 * 1024 },
      receive,
    );
    webhooks.post('/api/webhooks/shopify', { bodyLimit: 2 * 1024 * 1024 }, receive);
  });
}
