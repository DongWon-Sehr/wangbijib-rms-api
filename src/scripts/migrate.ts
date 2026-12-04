import { createDb } from '../infra/db/client.js';
import { runMigrations } from '../infra/db/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const { db, close } = createDb(url);
try {
  await runMigrations(db);
  console.log('migrations applied');
} finally {
  await close();
}
