import { z } from 'zod';
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('127.0.0.1'),
  PUBLIC_ORIGIN: z.url(),
  DATABASE_URL: z.string().min(1),
  DATABASE_AUTH_URL: z.string().min(1),
  DATABASE_WORKER_URL: z.string().optional(),
  REDIS_URL: z.url(),
  CLICKHOUSE_URL: z.url(),
  CLICKHOUSE_PASSWORD: z.string().min(1),
  CLICKHOUSE_DATABASE: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/)
    .default('commerce'),
  CLICKHOUSE_USER: z.string().default('default'),
  OIDC_ISSUER: z.url(),
  OIDC_CLIENT_ID: z.string().min(1),
  OIDC_CLIENT_SECRET: z.string().min(1),
  SHOPIFY_KMS_KEY_ID: z.string().optional(),
  SHOPIFY_SYNC_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  SHOPIFY_SCOPES: z
    .string()
    .regex(/^read_[a-z0-9_]+(?:,read_[a-z0-9_]+)*$/)
    .optional(),
  SHOPIFY_CLIENT_ID: z.string().optional(),
  SHOPIFY_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_PREVIOUS_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_TOKEN_KEY: z
    .string()
    .regex(/^(?:[a-fA-F0-9]{64})?$/)
    .optional(),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24).default(12),
});
export type Config = z.infer<typeof schema>;
export function getConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c = schema.parse(env);
  if (new URL(c.PUBLIC_ORIGIN).origin !== c.PUBLIC_ORIGIN)
    throw new Error('PUBLIC_ORIGIN must be an origin without a path or trailing slash');
  if (c.NODE_ENV === 'production') {
    for (const key of ['PUBLIC_ORIGIN', 'OIDC_ISSUER', 'CLICKHOUSE_URL'] as const)
      if (!c[key].startsWith('https://')) throw new Error(`${key} requires HTTPS in production`);
    if (!c.REDIS_URL.startsWith('rediss://')) throw new Error('Production Redis requires TLS');
    for (const key of ['DATABASE_URL', 'DATABASE_AUTH_URL'] as const) {
      const u = new URL(c[key]);
      if (!['verify-full'].includes(u.searchParams.get('sslmode') ?? ''))
        throw new Error(`${key} requires sslmode=verify-full`);
      if (u.username === 'postgres')
        throw new Error('Runtime cannot use the database administrator');
    }
    if (c.SHOPIFY_SYNC_ENABLED && !c.DATABASE_WORKER_URL)
      throw new Error('Shopify worker database identity is required');
    if (c.DATABASE_WORKER_URL && new URL(c.DATABASE_WORKER_URL).username === 'postgres')
      throw new Error('Worker cannot use the database administrator');
    if (
      c.DATABASE_WORKER_URL &&
      new URL(c.DATABASE_WORKER_URL).searchParams.get('sslmode') !== 'verify-full'
    )
      throw new Error('DATABASE_WORKER_URL requires sslmode=verify-full');
    if (c.CLICKHOUSE_USER === 'default')
      throw new Error('Production requires a restricted ClickHouse runtime user');
  }
  return c;
}
