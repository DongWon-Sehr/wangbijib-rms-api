import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { fixtureEnvSource } from './config/fixture-env.js';
import { createDb } from './infra/db/client.js';

it('GET /health reports the real DB connection', async () => {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const database = createDb(container.getConnectionUri());
  const app = await buildApp({ env: loadEnv(fixtureEnvSource), checkDb: database.ping, logger: false });
  try {
    const up = await app.inject({ method: 'GET', url: '/health' });
    expect(up.statusCode).toBe(200);
    await container.stop();
    const down = await app.inject({ method: 'GET', url: '/health' });
    expect(down.statusCode).toBe(503);
  } finally {
    await app.close();
    await database.close().catch(() => {});
  }
}, 120_000);
