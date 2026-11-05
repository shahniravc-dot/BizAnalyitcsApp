import { getConfig } from '../../../packages/config/src/index.js';
import { PostgresRepository } from '../../../packages/database/src/index.js';
import { buildServer } from './server.js';
import { createOidcProvider } from './oidc.js';
const config = getConfig();
const app = await buildServer(config, new PostgresRepository(config), createOidcProvider(config));
await app.listen({ port: config.PORT, host: config.HOST });
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    void app.close();
  });
