import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { getConfig } from '../packages/config/src/index.js';
import { warehouseQuery } from '../packages/database/src/clickhouse.js';
const config = getConfig();
if (!process.env.DATABASE_ADMIN_URL)
  throw new Error('DATABASE_ADMIN_URL is required for migrations only');
const db = new pg.Client({
  connectionString: process.env.DATABASE_ADMIN_URL,
  connectionTimeoutMillis: 5000,
});
const digest = (sql: string) =>
  createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
try {
  await db.connect();
  await db.query('SELECT pg_advisory_lock(794322)');
  await db.query(
    `CREATE TABLE IF NOT EXISTS public.schema_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  const files = (await readdir('packages/database/migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = await readFile(`packages/database/migrations/${file}`, 'utf8');
    const checksum = digest(sql);
    const applied = await db.query('SELECT checksum FROM public.schema_migrations WHERE name=$1', [
      file,
    ]);
    if (applied.rowCount) {
      if (applied.rows[0].checksum !== checksum)
        throw new Error(`Applied migration changed: ${file}`);
      continue;
    }
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query('INSERT INTO public.schema_migrations(name,checksum) VALUES($1,$2)', [
        file,
        checksum,
      ]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    console.log(`PostgreSQL applied ${file}`);
  }
  if (config.NODE_ENV !== 'production' && process.env.PGWORKER_PASSWORD) {
    const role = await db.query<{ statement: string }>(
      "SELECT format('ALTER ROLE commerce_worker LOGIN PASSWORD %L',$1::text) AS statement",
      [process.env.PGWORKER_PASSWORD],
    );
    await db.query(role.rows[0]!.statement);
  }
  // The PostgreSQL advisory lock also serializes warehouse migrations across app deploys.
  await warehouseQuery(
    config,
    `CREATE TABLE IF NOT EXISTS schema_migrations(name String,checksum String,applied_at DateTime DEFAULT now()) ENGINE=ReplacingMergeTree(applied_at) ORDER BY name`,
  );
  const warehouseFiles = (await readdir('warehouse/migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const rows = await warehouseQuery(
    config,
    'SELECT name,checksum FROM schema_migrations FINAL FORMAT JSONEachRow',
  );
  const appliedRows = new Map(
    rows
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const r = JSON.parse(line);
        return [r.name, r.checksum];
      }),
  );
  for (const file of warehouseFiles) {
    const sql = await readFile(`warehouse/migrations/${file}`, 'utf8');
    const checksum = digest(sql);
    if (appliedRows.has(file)) {
      if (appliedRows.get(file) !== checksum)
        throw new Error(`Applied warehouse migration changed: ${file}`);
      continue;
    }
    // Repository-owned SQL uses no semicolons in literals. Each statement is retryable IF NOT EXISTS.
    for (const statement of sql
      .replace(/^--.*$/gm, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean))
      await warehouseQuery(config, statement);
    await warehouseQuery(
      config,
      `INSERT INTO schema_migrations FORMAT JSONEachRow\n${JSON.stringify({ name: file, checksum })}`,
    );
    console.log(`ClickHouse applied ${file}`);
  }
} finally {
  await db.end();
}
