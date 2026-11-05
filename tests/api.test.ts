import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../apps/api/src/server.js';
import { getConfig } from '../packages/config/src/index.js';
import type { Repository } from '../packages/database/src/index.js';
import type { OidcProvider } from '../apps/api/src/oidc.js';
import type { Session, Membership, Store } from '../packages/contracts/src/index.js';
const tenant = 'b0000000-0000-4000-8000-000000000001';
const session: Session = {
  userId: 'a0000000-0000-4000-8000-000000000001',
  email: 'test@example.test',
  name: 'Test',
  csrfToken: 'c'.repeat(43),
  sessionHash: 'a'.repeat(64),
};
const config = getConfig({
  NODE_ENV: 'test',
  PUBLIC_ORIGIN: 'http://localhost:3000',
  DATABASE_URL: 'postgresql://app:test@localhost/test',
  DATABASE_AUTH_URL: 'postgresql://auth:test@localhost/test',
  REDIS_URL: 'redis://localhost:6379',
  CLICKHOUSE_URL: 'http://localhost:8123',
  CLICKHOUSE_PASSWORD: 'test',
  OIDC_ISSUER: 'http://localhost:8080/realms/test',
  OIDC_CLIENT_ID: 'test',
  OIDC_CLIENT_SECRET: 'test',
});
let app: FastifyInstance;
let repo: Repository;
let provider: OidcProvider;
let member: Membership;
let valid: boolean;
const cookies = { commerce_session: 'valid-token' };
const headers = { origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken };
beforeEach(async () => {
  member = { tenant_id: tenant, name: 'Test Organization', role: 'owner' };
  valid = true;
  repo = {
    session: vi.fn(async (token) => (token === 'valid-token' && valid ? session : null)),
    saveFlow: vi.fn(async () => {}),
    consumeFlow: vi.fn(async () => ({ verifier: 'verifier', nonce: 'nonce' })),
    createSession: vi.fn(async () => 'new-token'),
    revokeSession: vi.fn(async () => {
      valid = false;
    }),
    memberships: vi.fn(async () => [member]),
    createTenant: vi.fn(async () => tenant),
    stores: vi.fn(async () => []),
    connections: vi.fn(async () => []),
    createStore: vi.fn(
      async (_s, t, input) =>
        ({
          ...input,
          id: 'new-store',
          tenant_id: t,
          created_at: new Date().toISOString(),
        }) as Store,
    ),
    ping: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  provider = {
    start: vi.fn(async () => ({
      state: 'test-state',
      flow: { verifier: 'verifier', nonce: 'nonce' },
      url: 'http://localhost:8080/auth?state=test-state',
    })),
    complete: vi.fn(async () => ({
      issuer: config.OIDC_ISSUER,
      subject: 'subject',
      email: 'test@example.test',
      name: 'Test',
    })),
  };
  app = await buildServer(config, repo, provider);
});
afterEach(async () => app.close());
describe('API authentication and authorization', () => {
  it('protects integration status with organization membership', async () => {
    expect((await app.inject(`/api/tenants/${tenant}/integrations`)).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: '/api/tenants/b0000000-0000-4000-8000-000000000002/integrations',
          cookies,
        })
      ).statusCode,
    ).toBe(404);
    expect(repo.connections).not.toHaveBeenCalled();
    const response = await app.inject({ url: `/api/tenants/${tenant}/integrations`, cookies });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ connections: [] });
    expect(repo.connections).toHaveBeenCalledWith(session, tenant);
  });
  it('allows liveness without a session but protects user data', async () => {
    expect((await app.inject('/api/health/live')).statusCode).toBe(200);
    expect((await app.inject('/api/me')).statusCode).toBe(401);
    expect((await app.inject(`/api/tenants/${tenant}/stores`)).statusCode).toBe(401);
  });
  it('does not expose session hashes or secrets from /me', async () => {
    const r = await app.inject({ url: '/api/me', cookies });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(session.sessionHash);
    expect(r.json().csrfToken).toBe(session.csrfToken);
  });
  it('rejects cross-tenant reads before querying stores', async () => {
    const r = await app.inject({
      url: '/api/tenants/b0000000-0000-4000-8000-000000000002/stores',
      cookies,
    });
    expect(r.statusCode).toBe(404);
    expect(repo.stores).not.toHaveBeenCalled();
  });
  it('rejects a CSRF request and a foreign origin', async () => {
    for (const h of [
      { origin: 'http://localhost:3000' },
      { ...headers, origin: 'https://attacker.invalid' },
    ]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/tenants',
            cookies,
            headers: h,
            payload: { name: 'Test organization' },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(repo.createTenant).not.toHaveBeenCalled();
  });
  it('treats malformed multi-byte CSRF tokens as forbidden', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/tenants',
          cookies,
          headers: { ...headers, 'x-csrf-token': 'é'.repeat(43) },
          payload: { name: 'Business' },
        })
      ).statusCode,
    ).toBe(403);
  });
  it('requires owner/admin to create a store', async () => {
    member.role = 'read-only';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/tenants/${tenant}/stores`,
          cookies,
          headers,
          payload: { name: 'Studio', vertical: 'home-art', timezone: 'UTC', currency: 'USD' },
        })
      ).statusCode,
    ).toBe(403);
    expect(repo.createStore).not.toHaveBeenCalled();
  });
  it('accepts a valid owner store and rejects injected tenant fields', async () => {
    const payload = {
      name: 'Studio',
      vertical: 'home-art',
      timezone: 'America/Los_Angeles',
      currency: 'USD',
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/tenants/${tenant}/stores`,
          cookies,
          headers,
          payload,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/tenants/${tenant}/stores`,
          cookies,
          headers,
          payload: { ...payload, tenant_id: 'forged' },
        })
      ).statusCode,
    ).toBe(400);
  });
  it('invalidates the server-side session on logout', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/logout', cookies, headers });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', cookies })).statusCode).toBe(401);
  });
  it('stores a browser-bound short-lived OAuth flow', async () => {
    const r = await app.inject('/api/auth/login');
    expect(r.statusCode).toBe(302);
    expect(repo.saveFlow).toHaveBeenCalledWith('test-state', expect.any(String), {
      verifier: 'verifier',
      nonce: 'nonce',
    });
    expect(r.headers['set-cookie']).toContain('HttpOnly');
    expect(r.headers['set-cookie']).toContain('SameSite=Lax');
  });
  it('rejects a callback without the browser cookie or a consumed flow', async () => {
    expect((await app.inject('/api/auth/callback?state=test-state&code=test')).statusCode).toBe(
      400,
    );
    vi.mocked(repo.consumeFlow).mockResolvedValue(null);
    expect(
      (
        await app.inject({
          url: '/api/auth/callback?state=test-state&code=test',
          cookies: { commerce_flow: 'browser' },
        })
      ).statusCode,
    ).toBe(400);
    expect(provider.complete).not.toHaveBeenCalled();
  });
  it('issues a session only after the provider validates the callback', async () => {
    const r = await app.inject({
      url: '/api/auth/callback?state=test-state&code=test',
      cookies: { commerce_flow: 'browser' },
    });
    expect(r.statusCode).toBe(302);
    expect(r.headers['set-cookie']).toEqual(
      expect.arrayContaining([expect.stringContaining('commerce_session=new-token')]),
    );
    vi.mocked(provider.complete).mockRejectedValue(new Error('Invalid nonce'));
    expect(
      (
        await app.inject({
          url: '/api/auth/callback?state=test-state&code=test',
          cookies: { commerce_flow: 'browser' },
        })
      ).statusCode,
    ).toBe(401);
    expect(repo.createSession).toHaveBeenCalledTimes(1);
  });
  it('reports unavailable dependencies without leaking connection information', async () => {
    vi.mocked(repo.ping).mockRejectedValue(new Error('password=secret'));
    const r = await app.inject('/api/health/ready');
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain('password');
  });
});
