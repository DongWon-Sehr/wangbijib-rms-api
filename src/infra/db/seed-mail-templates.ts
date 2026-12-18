import { readFile } from 'node:fs/promises';
import type { Db } from './client.js';
import { isNotNull } from 'drizzle-orm';
import { mailTemplates, systemCodeVariants } from './schema/index.js';

// Initial mail template content (copied into dist by the build, so containers need no extra file).
const seedFile = new URL('./seed-data/mail-templates.json', import.meta.url).pathname;

interface SeedRow {
  id?: string;
  systemCode: string | null;
  name: string;
  subject: string;
  bodyHtml: string;
  requiresAltBranch: boolean;
}

/**
 * Inserts missing templates, never overwriting console edits. Automatic mails (systemCode) run on every migrate
 * because sends need them; staff templates only via the seed script, so a deleted one is not recreated by deploys.
 */
export async function seedMailTemplates(db: Db, { includeStaff }: { includeStaff: boolean }): Promise<number> {
  // A renamed system code (RENAMED_SYSTEM_CODES) conflicts with nothing, so skip a row whose old code already exists.
  const existing = new Set(
    (await db.select({ code: mailTemplates.systemCode }).from(mailTemplates).where(isNotNull(mailTemplates.systemCode))).map((r) => r.code),
  );
  const rows = (JSON.parse(await readFile(seedFile, 'utf8')) as SeedRow[])
    .filter((r) => includeStaff || r.systemCode)
    .filter((r) => !r.systemCode || !systemCodeVariants(r.systemCode).some((c) => existing.has(c)));
  if (!rows.length) return 0;
  const inserted = await db
    .insert(mailTemplates)
    .values(rows.map((r) => ({ ...r, isActive: true })))
    .onConflictDoNothing()
    .returning({ id: mailTemplates.id });
  return inserted.length;
}
