import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
const db = new PGlite();
const alice = 'a0000000-0000-4000-8000-000000000001',
  bob = 'a0000000-0000-4000-8000-000000000002';
const tenantA = 'b0000000-0000-4000-8000-000000000001',
  tenantB = 'b0000000-0000-4000-8000-000000000002';
const hashA = 'a'.repeat(64),
  hashB = 'b'.repeat(64),
  hashExpired = 'c'.repeat(64);
async function scoped<T>(token: string, tenant: string, action: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN; SET LOCAL ROLE commerce_app;');
  try {
    await db.query(
      "SELECT set_config('app.session_hash',$1,true),set_config('app.tenant_id',$2,true)",
      [token, tenant],
    );
    return await action();
  } finally {
    await db.exec('ROLLBACK;');
  }
}
beforeAll(async () => {
  await db.exec(
    'CREATE ROLE commerce_app NOSUPERUSER NOBYPASSRLS; CREATE ROLE commerce_auth NOSUPERUSER NOBYPASSRLS;',
  );
  await db.exec(await readFile('packages/database/migrations/001_foundation.sql', 'utf8'));
  await db.query(
    "INSERT INTO identity.users(id,issuer,subject,email,display_name) VALUES($1,'test','alice','alice@test.invalid','Alice'),($2,'test','bob','bob@test.invalid','Bob')",
    [alice, bob],
  );
  await db.query(
    "INSERT INTO identity.sessions(token_hash,user_id,csrf_token,expires_at) VALUES($1,$2,'csrf',now()+interval '1 hour'),($3,$4,'csrf',now()+interval '1 hour'),($5,$2,'csrf',now()-interval '1 second')",
    [hashA, alice, hashB, bob, hashExpired],
  );
  await db.query("INSERT INTO hub.tenants(id,name) VALUES($1,'Business A'),($2,'Business B')", [
    tenantA,
    tenantB,
  ]);
  await db.query(
    "INSERT INTO hub.memberships(tenant_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')",
    [tenantA, alice, tenantB, bob],
  );
  await db.query(
    "INSERT INTO hub.stores(tenant_id,name,vertical,timezone,currency) VALUES($1,'Studio A','home-art','UTC','USD'),($2,'Studio B','home-art','UTC','USD')",
    [tenantA, tenantB],
  );
}, 30000);
afterAll(async () => db.close());
describe('PostgreSQL engine tenant security', () => {
  it('returns only the current business stores', async () => {
    await scoped(hashA, tenantA, async () =>
      expect(
        (await db.query<{ name: string }>('SELECT name FROM hub.stores')).rows.map((r) => r.name),
      ).toEqual(['Studio A']),
    );
  });
  it('does not trust a forged tenant context', async () => {
    await scoped(hashA, tenantB, async () =>
      expect((await db.query('SELECT * FROM hub.stores')).rows).toEqual([]),
    );
  });
  it('rejects expired sessions even with the correct tenant', async () => {
    await scoped(hashExpired, tenantA, async () =>
      expect((await db.query('SELECT * FROM hub.stores')).rows).toEqual([]),
    );
  });
  it('fails closed with no session and clears transaction-local scope', async () => {
    await db.exec('BEGIN; SET LOCAL ROLE commerce_app;');
    try {
      expect((await db.query('SELECT * FROM hub.stores')).rows).toEqual([]);
    } finally {
      await db.exec('ROLLBACK');
    }
  });
  it('prevents cross-tenant writes at the database boundary', async () => {
    await expect(
      scoped(hashA, tenantB, () =>
        db.query(
          "INSERT INTO hub.stores(tenant_id,name,vertical,timezone,currency) VALUES($1,'Unauthorized','home-art','UTC','USD')",
          [tenantB],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });
  it('permits an owner to insert their own store', async () => {
    await scoped(hashA, tenantA, async () =>
      expect(
        (
          await db.query(
            "INSERT INTO hub.stores(tenant_id,name,vertical,timezone,currency) VALUES($1,'New Store','fashion','UTC','USD') RETURNING name",
            [tenantA],
          )
        ).rows,
      ).toHaveLength(1),
    );
  });
  it('prevents a read-only member from writing', async () => {
    await db.query(
      "INSERT INTO hub.memberships(tenant_id,user_id,role) VALUES($1,$2,'read-only')",
      [tenantA, bob],
    );
    try {
      await scoped(hashB, tenantA, async () =>
        expect((await db.query('SELECT * FROM hub.stores')).rows).toHaveLength(1),
      );
      await expect(
        scoped(hashB, tenantA, () =>
          db.query(
            "INSERT INTO hub.stores(tenant_id,name,vertical,timezone,currency) VALUES($1,'Forbidden','fashion','UTC','USD')",
            [tenantA],
          ),
        ),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await db.query('DELETE FROM hub.memberships WHERE tenant_id=$1 AND user_id=$2', [
        tenantA,
        bob,
      ]);
    }
  });
  it('prevents changing store ownership to another tenant', async () => {
    await expect(
      scoped(hashA, tenantA, () => db.query('UPDATE hub.stores SET tenant_id=$1', [tenantB])),
    ).rejects.toThrow(/row-level security/);
  });
  it('limits membership discovery to the session identity', async () => {
    await scoped(hashA, tenantA, async () =>
      expect(
        (
          await db.query<{ name: string }>('SELECT * FROM hub.my_memberships($1)', [hashA])
        ).rows.map((r) => r.name),
      ).toEqual(['Business A']),
    );
  });
  it('cannot read raw sessions or change roles as the application', async () => {
    await expect(
      scoped(hashA, tenantA, () => db.query('SELECT * FROM identity.sessions')),
    ).rejects.toThrow(/permission denied/);
    await expect(
      scoped(hashA, tenantA, () => db.query("UPDATE hub.memberships SET role='owner'")),
    ).rejects.toThrow(/permission denied/);
  });
  it('creates an organization and owner membership atomically', async () => {
    await scoped(hashA, tenantA, async () => {
      const result = await db.query<{ id: string }>('SELECT hub.create_tenant($1,$2) AS id', [
        hashA,
        'New Business',
      ]);
      const memberships = await db.query<{ tenant_id: string; role: string }>(
        'SELECT * FROM hub.my_memberships($1)',
        [hashA],
      );
      expect(memberships.rows.find((r) => r.tenant_id === result.rows[0]?.id)?.role).toBe('owner');
    });
  });
  it('refuses onboarding from an expired session', async () => {
    await expect(
      scoped(hashExpired, tenantA, () =>
        db.query("SELECT hub.create_tenant($1,'Denied')", [hashExpired]),
      ),
    ).rejects.toThrow(/Invalid session/);
  });
  it('enforces tenant-aware foreign keys', async () => {
    const store = (
      await db.query<{ id: string }>('SELECT id FROM hub.stores WHERE tenant_id=$1', [tenantB])
    ).rows[0]!;
    await expect(
      db.query(
        "INSERT INTO hub.source_connections(tenant_id,store_id,provider) VALUES($1,$2,'shopify')",
        [tenantA, store.id],
      ),
    ).rejects.toThrow(/foreign key/);
  });
  it('uses forced row policies on all tenant-owned tables', async () => {
    const result = await db.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      "SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='hub'::regnamespace AND relkind='r'",
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(9);
    for (const row of result.rows) {
      expect(row.relrowsecurity, row.relname).toBe(true);
      expect(row.relforcerowsecurity, row.relname).toBe(true);
    }
  });
});
