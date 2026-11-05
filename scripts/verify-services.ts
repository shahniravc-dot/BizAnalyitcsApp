import pg from 'pg';
import { Queue } from 'bullmq';
import { readFile, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { getConfig } from '../packages/config/src/index.js';
import { warehouseQuery } from '../packages/database/src/clickhouse.js';
const config = getConfig();
if (
  config.NODE_ENV !== 'development' ||
  !['localhost', '127.0.0.1'].includes(new URL(config.CLICKHOUSE_URL).hostname)
)
  throw new Error(
    'Service verification writes temporary test data and requires local development services',
  );
const db = new pg.Client({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 5000 });
const redis = new URL(config.REDIS_URL);
const queue = new Queue('platform-health', {
  connection: {
    host: redis.hostname,
    port: Number(redis.port || 6379),
    password: decodeURIComponent(redis.password),
    connectTimeout: 5000,
    retryStrategy: () => null,
  },
});
try {
  await db.connect();
  const role = await db.query(
    'SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
  );
  if (role.rows[0].rolsuper || role.rows[0].rolbypassrls)
    throw new Error('Unsafe application database role');
  if ((await db.query('SELECT * FROM hub.stores')).rowCount !== 0)
    throw new Error('Unscoped database query leaked stores');
  console.log('PASS PostgreSQL restricted role and fail-closed tenant scope');
  await queue.getJobCounts();
  console.log('PASS Redis');
  const tables = JSON.parse(await warehouseQuery(config, 'SHOW TABLES FORMAT JSON')).data as {
    name: string;
  }[];
  for (const name of [
    'raw_events',
    'staging_entities',
    'core_orders',
    'current_orders',
    'vertical_home_art',
  ])
    if (!tables.some((t) => t.name === name)) throw new Error(`Missing warehouse table: ${name}`);
  console.log('PASS ClickHouse foundation tables');
  const temporaryDatabase = `phase2_verify_${randomBytes(6).toString('hex')}`;
  await warehouseQuery(config, `CREATE DATABASE ${temporaryDatabase}`);
  const testConfig = { ...config, CLICKHOUSE_DATABASE: temporaryDatabase };
  try {
    for (const file of (await readdir('warehouse/migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const sql = await readFile(`warehouse/migrations/${file}`, 'utf8');
      for (const statement of sql
        .replace(/^--.*$/gm, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean))
        await warehouseQuery(testConfig, statement);
    }
    const base = {
      tenant_id: '10000000-0000-4000-8000-000000000001',
      store_id: '20000000-0000-4000-8000-000000000001',
      source_id: '30000000-0000-4000-8000-000000000001',
      external_id: 'test-order',
      created_at: '2026-01-01 00:00:00.000',
      source_updated_at: '2026-01-02 00:00:00.000',
      version: 2,
      gross_amount: '20.0000',
      currency: 'USD',
    };
    const rows = [
      base,
      { ...base, version: 1, gross_amount: '10.0000' },
      base,
      { ...base, tenant_id: '10000000-0000-4000-8000-000000000002', gross_amount: '50.0000' },
    ];
    await warehouseQuery(
      testConfig,
      `INSERT INTO core_orders FORMAT JSONEachRow\n${rows.map((r) => JSON.stringify(r)).join('\n')}`,
    );
    const current = JSON.parse(
      await warehouseQuery(
        testConfig,
        `SELECT count() AS count, sum(gross_amount) AS gross FROM current_orders WHERE tenant_id='${base.tenant_id}' FORMAT JSON`,
      ),
    ).data[0];
    if (Number(current.count) !== 1 || Number(current.gross) !== 20)
      throw new Error('Warehouse duplicate/late-version isolation check failed');
    await warehouseQuery(
      testConfig,
      `INSERT INTO core_orders FORMAT JSONEachRow\n${JSON.stringify({ ...base, version: 3, is_deleted: 1 })}`,
    );
    if (
      Number(
        (
          await warehouseQuery(
            testConfig,
            `SELECT count() FROM current_orders WHERE tenant_id='${base.tenant_id}'`,
          )
        ).trim(),
      ) !== 0
    )
      throw new Error('Warehouse tombstone check failed');
    console.log('PASS warehouse duplicate, late-version, tenant predicate and tombstone behavior');
  } finally {
    // Only the random, temporary database created above is removed. Application data is untouched.
    await warehouseQuery(config, `DROP DATABASE ${temporaryDatabase} SYNC`);
  }
  const discovery = await fetch(`${config.OIDC_ISSUER}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5000),
  });
  if (
    !discovery.ok ||
    ((await discovery.json()) as { issuer: string }).issuer !== config.OIDC_ISSUER
  )
    throw new Error('OIDC discovery mismatch');
  console.log('PASS OIDC discovery');
} finally {
  await db.end();
  await queue.close();
}
