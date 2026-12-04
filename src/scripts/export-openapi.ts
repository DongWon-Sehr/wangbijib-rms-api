import { readFile, writeFile } from 'node:fs/promises';
import { buildApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { fixtureEnvSource } from '../config/fixture-env.js';

// Exports openapi.json (SSOT for booking/console types). `--check` fails on drift (backend-architecture.md 7.1).
const env = loadEnv(fixtureEnvSource);

const app = await buildApp({ env, checkDb: async () => false, logger: false });
await app.ready();
const spec = `${JSON.stringify(app.swagger(), null, 2)}\n`;
await app.close();

const file = new URL('../../openapi.json', import.meta.url);
if (process.argv.includes('--check')) {
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current !== spec) {
    console.error('openapi.json is out of date. Run `pnpm openapi:export` and commit the result.');
    process.exit(1);
  }
  console.log('openapi.json is up to date.');
} else {
  await writeFile(file, spec);
  console.log('openapi.json written.');
}
