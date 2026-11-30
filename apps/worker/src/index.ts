import { Queue, Worker } from 'bullmq';
import { startShopifyWorker } from './shopify.js';
import pg from 'pg';
import { getConfig } from '../../../packages/config/src/index.js';
import { warehouseQuery } from '../../../packages/database/src/clickhouse.js';
const config = getConfig();
const redis = new URL(config.REDIS_URL);
const connection = {
  host: redis.hostname,
  port: Number(redis.port || 6379),
  username: redis.username || undefined,
  password: decodeURIComponent(redis.password),
  ...(redis.protocol === 'rediss:' ? { tls: {} } : {}),
};
const db = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 5000,
});
const queue = new Queue('platform-health', { connection });
const worker = new Worker(
  'platform-health',
  async (job) => {
    if (job.name !== 'check') throw new Error('Unsupported platform job');
    await db.query('SELECT 1');
    await warehouseQuery(config, 'SELECT 1');
    return { status: 'ready', checkedAt: new Date().toISOString() };
  },
  { connection, concurrency: 1 },
);
worker.on('completed', () =>
  console.log(JSON.stringify({ event: 'worker.health', status: 'ready' })),
);
worker.on('failed', () =>
  console.error(JSON.stringify({ event: 'worker.health', status: 'unavailable' })),
);
worker.on('error', () => console.error(JSON.stringify({ event: 'worker.connection_error' })));
await queue.upsertJobScheduler(
  'health-every-minute',
  { every: 60000 },
  {
    name: 'check',
    data: {},
    opts: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 10,
      removeOnFail: 20,
    },
  },
);
const shopifyWorker = startShopifyWorker(config);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await shopifyWorker.close();
  await worker.close();
  await queue.close();
  await db.end();
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    void close();
  });
