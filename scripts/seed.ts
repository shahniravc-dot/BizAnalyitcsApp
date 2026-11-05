import { readFile } from 'node:fs/promises';
import pg from 'pg';
if (process.env.NODE_ENV !== 'development')
  throw new Error('Seed is restricted to local development');
if (!process.env.DATABASE_ADMIN_URL || !process.env.OIDC_ISSUER)
  throw new Error('Run npm run setup first');
const connection = new URL(process.env.DATABASE_ADMIN_URL);
if (!['localhost', '127.0.0.1', '[::1]'].includes(connection.hostname))
  throw new Error('Seed requires a loopback database');
const registry = JSON.parse(await readFile('packages/verticals/registry.json', 'utf8')) as {
  id: string;
  seedStore: string;
}[];
const db = new pg.Client({
  connectionString: process.env.DATABASE_ADMIN_URL,
  connectionTimeoutMillis: 5000,
});
try {
  await db.connect();
  await db.query('BEGIN');
  const users = [
    ['00000000-0000-4000-8000-000000000001', 'pilot@example.test', 'Studio Owner'],
    ['00000000-0000-4000-8000-000000000002', 'other@example.test', 'Other Owner'],
  ];
  const userIds: string[] = [];
  for (const [subject, email, name] of users) {
    const result = await db.query(
      'INSERT INTO identity.users(issuer,subject,email,display_name) VALUES($1,$2,$3,$4) ON CONFLICT(issuer,subject) DO UPDATE SET display_name=excluded.display_name RETURNING id',
      [process.env.OIDC_ISSUER, subject, email, name],
    );
    userIds.push(result.rows[0].id);
  }
  const tenants = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
  for (let i = 0; i < tenants.length; i++) {
    await db.query('INSERT INTO hub.tenants(id,name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING', [
      tenants[i],
      i === 0 ? 'Atelier Collective · sample' : 'Other Business · sample',
    ]);
    await db.query(
      "INSERT INTO hub.memberships(tenant_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING",
      [tenants[i], userIds[i]],
    );
  }
  for (const [index, vertical] of registry.entries()) {
    await db.query(
      'INSERT INTO hub.stores(id,tenant_id,name,vertical,timezone,currency) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [
        `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        tenants[0],
        `${vertical.seedStore} · sample`,
        vertical.id,
        'America/Los_Angeles',
        'USD',
      ],
    );
  }
  await db.query(
    "INSERT INTO hub.stores(id,tenant_id,name,vertical,timezone,currency) VALUES('20000000-0000-4000-8000-000000000099',$1,'Private Gallery · sample','home-art','Europe/London','GBP') ON CONFLICT DO NOTHING",
    [tenants[1]],
  );
  await db.query('COMMIT');
  console.log(
    'Seeded five sample vertical stores and a separate isolation-test organization. No real commerce data was created.',
  );
  console.log(
    'Sign in as pilot@example.test or other@example.test. Password: SEED_USER_PASSWORD in .env.',
  );
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  await db.end();
}
