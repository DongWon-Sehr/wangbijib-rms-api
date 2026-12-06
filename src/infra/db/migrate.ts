import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Db } from './client.js';

export const migrationsFolder = new URL('./migrations', import.meta.url).pathname;

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder });
}
