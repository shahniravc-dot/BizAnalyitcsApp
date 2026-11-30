import { registerShopify } from './shopify.js';
import Fastify, { LogController } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { timingSafeEqual } from 'node:crypto';
import { ZodError } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../../../packages/config/src/index.js';
import {
  canManageStores,
  createTenantSchema,
  storeSchema,
  uuid,
  verticalIds,
} from '../../../packages/contracts/src/index.js';
import type { Session } from '../../../packages/contracts/src/index.js';
import { secret } from '../../../packages/database/src/index.js';
import type { Repository } from '../../../packages/database/src/index.js';
import type { OidcProvider } from './oidc.js';

class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
export async function buildServer(config: Config, repo: Repository, oidc: OidcProvider) {
  const app = Fastify({
    bodyLimit: 64 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers.set-cookie'],
            level: 'info',
          },
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });
  const secure = config.NODE_ENV === 'production';
  const sessionCookie = secure ? '__Host-commerce_session' : 'commerce_session';
  const flowCookie = secure ? '__Host-commerce_flow' : 'commerce_flow';
  const cookieOptions = { path: '/', httpOnly: true, secure, sameSite: 'lax' as const };
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
  });
  app.addHook('onResponse', async (req, reply) => {
    req.log.info(
      {
        requestId: req.id,
        method: req.method,
        route: req.routeOptions.url,
        statusCode: reply.statusCode,
      },
      'request completed',
    );
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        error: 'Validation failed',
        issues: error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      });
    if (error instanceof HttpError)
      return reply.code(error.statusCode).send({ error: error.message });
    const known = error as { statusCode?: number; code?: string };
    if (known.statusCode && known.statusCode >= 400 && known.statusCode < 500)
      return reply
        .code(known.statusCode)
        .send({ error: known.statusCode === 429 ? 'Too many requests' : 'Invalid request' });
    if (known.code === '42501') return reply.code(403).send({ error: 'Access denied' });
    if (known.code === '23514')
      return reply.code(409).send({ error: 'Organization limit or data constraint reached' });
    app.log.error(
      { errorType: error instanceof Error ? error.name : 'UnknownError' },
      'request failed',
    );
    return reply
      .code(503)
      .send({ error: 'Service temporarily unavailable. Check that local services are running.' });
  });
  async function session(req: FastifyRequest): Promise<Session> {
    const token = req.cookies[sessionCookie];
    if (!token || token.length > 200) throw new HttpError(401, 'Sign in to continue');
    const s = await repo.session(token);
    if (!s) throw new HttpError(401, 'Session expired. Sign in again');
    return s;
  }
  function csrf(req: FastifyRequest, s: Session) {
    const value = req.headers['x-csrf-token'];
    if (
      req.headers.origin !== config.PUBLIC_ORIGIN ||
      typeof value !== 'string' ||
      Buffer.byteLength(value) !== Buffer.byteLength(s.csrfToken) ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(s.csrfToken))
    )
      throw new HttpError(403, 'Invalid request origin or CSRF token');
  }
  async function scope(req: FastifyRequest, write = false) {
    const s = await session(req);
    if (write) csrf(req, s);
    const tenant = uuid.parse((req.params as { tenant: string }).tenant);
    const membership = (await repo.memberships(s)).find((m) => m.tenant_id === tenant);
    if (!membership) throw new HttpError(404, 'Organization not found');
    if (write && !canManageStores(membership.role))
      throw new HttpError(403, 'Owner or admin access is required');
    return { s, tenant };
  }
  app.get('/api/health/live', async () => ({ status: 'alive', phase: 2 }));
  app.get('/api/health/ready', async (_req, reply) => {
    try {
      await repo.ping();
      return { status: 'ready', services: { postgres: 'ready' } };
    } catch {
      return reply.code(503).send({ status: 'unavailable', services: { postgres: 'unavailable' } });
    }
  });
  app.get(
    '/api/auth/login',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (_req, reply) => {
      const auth = await oidc.start();
      const browser = secret();
      await repo.saveFlow(auth.state, browser, auth.flow);
      reply.setCookie(flowCookie, browser, { ...cookieOptions, maxAge: 600 });
      return reply.redirect(auth.url);
    },
  );
  app.get('/api/auth/callback', async (req, reply) => {
    const state = (req.query as { state?: string }).state;
    const browser = req.cookies[flowCookie];
    reply.clearCookie(flowCookie, cookieOptions);
    if (typeof state !== 'string' || state.length > 200 || !browser)
      throw new HttpError(400, 'Sign-in expired. Please try again');
    const flow = await repo.consumeFlow(state, browser);
    if (!flow) throw new HttpError(400, 'Invalid or already used sign-in request');
    let identity;
    try {
      identity = await oidc.complete(new URL(req.raw.url!, config.PUBLIC_ORIGIN), state, flow);
    } catch {
      throw new HttpError(401, 'Sign-in could not be verified. Use a verified email and try again');
    }
    if (req.cookies[sessionCookie]) await repo.revokeSession(req.cookies[sessionCookie]!);
    const token = await repo.createSession(identity, config.SESSION_TTL_HOURS);
    reply.setCookie(sessionCookie, token, {
      ...cookieOptions,
      maxAge: config.SESSION_TTL_HOURS * 3600,
    });
    return reply.redirect('/');
  });
  app.post('/api/auth/logout', async (req, reply) => {
    const s = await session(req);
    csrf(req, s);
    await repo.revokeSession(req.cookies[sessionCookie]!);
    reply.clearCookie(sessionCookie, cookieOptions);
    return { ok: true };
  });
  app.get('/api/me', async (req) => {
    const s = await session(req);
    return {
      user: { id: s.userId, name: s.name, email: s.email },
      csrfToken: s.csrfToken,
      memberships: await repo.memberships(s),
    };
  });
  app.get('/api/verticals', async (req) => {
    await session(req);
    return { verticals: verticalIds };
  });
  app.post(
    '/api/tenants',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const s = await session(req);
      csrf(req, s);
      const input = createTenantSchema.parse(req.body);
      const id = await repo.createTenant(s, input.name);
      return reply.code(201).send({ id });
    },
  );
  app.get('/api/tenants/:tenant/stores', async (req) => {
    const { s, tenant } = await scope(req);
    return { stores: await repo.stores(s, tenant) };
  });
  app.get('/api/tenants/:tenant/integrations', async (req) => {
    const { s, tenant } = await scope(req);
    return { connections: await repo.connections(s, tenant) };
  });
  app.post('/api/tenants/:tenant/stores', async (req, reply) => {
    const { s, tenant } = await scope(req, true);
    return reply
      .code(201)
      .send({ store: await repo.createStore(s, tenant, storeSchema.parse(req.body)) });
  });
  await registerShopify(app, config, repo.shopify, { session, scope });
  app.addHook('onClose', async () => repo.close());
  return app;
}
