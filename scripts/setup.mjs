import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

if (!existsSync('.env')) {
  const keys = [
    'POSTGRES_PASSWORD',
    'PGAPP_PASSWORD',
    'PGAUTH_PASSWORD',
    'REDIS_PASSWORD',
    'CLICKHOUSE_PASSWORD',
    'OIDC_CLIENT_SECRET',
    'KEYCLOAK_ADMIN_PASSWORD',
    'SEED_USER_PASSWORD',
  ];
  const values = Object.fromEntries(keys.map((key) => [key, randomBytes(24).toString('hex')]));
  let env = readFileSync('.env.example', 'utf8');
  for (const [key, value] of Object.entries(values))
    env = env.replace(`${key}=GENERATE_ME`, `${key}=${value}`);
  env = env
    .replace('postgres:GENERATE_ME', `postgres:${values.POSTGRES_PASSWORD}`)
    .replace('commerce_app:GENERATE_ME', `commerce_app:${values.PGAPP_PASSWORD}`)
    .replace('commerce_auth:GENERATE_ME', `commerce_auth:${values.PGAUTH_PASSWORD}`)
    .replace('redis://:GENERATE_ME', `redis://:${values.REDIS_PASSWORD}`);
  writeFileSync('.env', env, { mode: 0o600 });
}
process.loadEnvFile('.env');
mkdirSync('.local/keycloak', { recursive: true });
const realm = JSON.parse(readFileSync('infra/compose/realm.template.json', 'utf8'));
realm.clients[0].secret = process.env.OIDC_CLIENT_SECRET;
for (const user of realm.users) user.credentials[0].value = process.env.SEED_USER_PASSWORD;
writeFileSync('.local/keycloak/commerce-realm.json', JSON.stringify(realm, null, 2), {
  mode: 0o600,
});
console.log('Local configuration ready. Credentials are in .env (ignored by Git).');
console.log('Next: npm run infra:up, npm run db:migrate, npm run db:seed, npm run dev');
