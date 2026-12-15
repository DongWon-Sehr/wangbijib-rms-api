import net from 'node:net';
import { buildApp } from './app.js';
import { EnvError, loadEnv } from './config/env.js';
import { createDb } from './infra/db/client.js';

async function main() {
  // Node's happy eyeballs gives each address 250 ms by default and then drops it. The TCP handshake to
  // api.telegram.org (Europe) from the server takes about that long, so fetch failed with ETIMEDOUT at random.
  net.setDefaultAutoSelectFamilyAttemptTimeout(2_500);
  let env;
  try {
    env = loadEnv();
  } catch (e) {
    if (e instanceof EnvError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }

  const database = createDb(env.DATABASE_URL);
  const app = await buildApp({ env, db: database.db, checkDb: database.ping });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await database.close();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  await app.listen({ port: env.PORT, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
