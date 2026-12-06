import { and, eq, sql } from 'drizzle-orm';
import { createDb } from '../infra/db/client.js';
import { runMigrations } from '../infra/db/migrate.js';
import { adminUsers } from '../infra/db/schema/index.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const { db, close } = createDb(url);
try {
  await runMigrations(db);
  console.log('migrations applied');
  // Keep BOOTSTRAP_ADMIN_EMAIL a super admin without waiting for its next login (idempotent).
  const bootstrap = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  if (bootstrap) {
    await db
      .update(adminUsers)
      .set({ role: 'ADMIN', isSuperAdmin: true })
      .where(and(sql`lower(${adminUsers.email}) = ${bootstrap}`, eq(adminUsers.approvalStatus, 'APPROVED')));
  }
} finally {
  await close();
}
