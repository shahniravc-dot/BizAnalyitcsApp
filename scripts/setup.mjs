import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

if (!existsSync('.env')) {
  const keys = [
    'POSTGRES_PASSWORD',
    'PGAPP_PASSWORD',
    'PGAUTH_PASSWORD',
    'PGWORKER_PASSWORD',
    'REDIS_PASSWORD',
    'CLICKHOUSE_PASSWORD',
    'OIDC_CLIENT_SECRET',
    'KEYCLOAK_ADMIN_PASSWORD',
    'SEED_USER_PASSWORD',
  ];
  const values = Object.fromEntries(keys.map((key) => [key, randomBytes(24).toString('hex')]));
  let env = readFileSync('.env.example', 'utf8');
  for (const [key, value] of Object.entries(values))
    env = env.replace(key + '=GENERATE_ME', key + '=' + value);
  env = env
    .replace('postgres:GENERATE_ME', 'postgres:' + values.POSTGRES_PASSWORD)
    .replace('commerce_app:GENERATE_ME', 'commerce_app:' + values.PGAPP_PASSWORD)
    .replace('commerce_auth:GENERATE_ME', 'commerce_auth:' + values.PGAUTH_PASSWORD)
    .replace('commerce_worker:GENERATE_ME', 'commerce_worker:' + values.PGWORKER_PASSWORD)
    .replace('redis://:GENERATE_ME', 'redis://:' + values.REDIS_PASSWORD);
  writeFileSync('.env', env, { mode: 0o600 });
}
process.loadEnvFile('.env');
let env = readFileSync('.env', 'utf8');
let workerPassword = process.env.PGWORKER_PASSWORD;
if (!workerPassword) {
  workerPassword = randomBytes(24).toString('hex');
  env += '\nPGWORKER_PASSWORD=' + workerPassword + '\n';
}
if (!process.env.DATABASE_WORKER_URL)
  env +=
    'DATABASE_WORKER_URL=postgresql://commerce_worker:' +
    encodeURIComponent(workerPassword) +
    '@127.0.0.1:5432/commerce\n';
if (!process.env.SHOPIFY_TOKEN_KEY) {
  const key = randomBytes(32).toString('hex');
  if (/^SHOPIFY_TOKEN_KEY=.*$/m.test(env))
    env = env.replace(/^SHOPIFY_TOKEN_KEY=.*$/m, 'SHOPIFY_TOKEN_KEY=' + key);
  else env += 'SHOPIFY_TOKEN_KEY=' + key + '\n';
}
writeFileSync('.env', env, { mode: 0o600 });
mkdirSync('.local/keycloak', { recursive: true });
const realm = JSON.parse(readFileSync('infra/compose/realm.template.json', 'utf8'));
realm.clients[0].secret = process.env.OIDC_CLIENT_SECRET;
const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000';
realm.clients[0].redirectUris = [origin + '/api/auth/callback'];
realm.clients[0].webOrigins = [origin];
for (const user of realm.users) user.credentials[0].value = process.env.SEED_USER_PASSWORD;
writeFileSync('.local/keycloak/commerce-realm.json', JSON.stringify(realm, null, 2), {
  mode: 0o600,
});
console.log('Local configuration ready. Credentials are in .env (ignored by Git).');
console.log('Next: npm run infra:up, npm run db:migrate, npm run db:seed, npm run dev');
