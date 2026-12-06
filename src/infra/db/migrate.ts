import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Db } from './client.js';
import { seedMailTemplates } from './seed-mail-templates.js';

export const migrationsFolder = new URL('./migrations', import.meta.url).pathname;

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder });
  // Automatic mail templates must exist for sends; insert-missing only (console edits are kept).
  await seedMailTemplates(db, { includeStaff: false });
}
