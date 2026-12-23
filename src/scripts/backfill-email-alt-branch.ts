// One-off: fill email_logs.alt_branch_id for alt-branch template mails sent before api 1.8.0, from the mail body
// Brevo still keeps. Run in the api container: `node dist/scripts/backfill-email-alt-branch.js [--apply]` (dry run by default).
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { createDb, type Db } from '../infra/db/client.js';
import { branches, emailLogs, mailTemplates, reservations } from '../infra/db/schema/index.js';
import { escapeHtml } from '../modules/notifications/templates.js';

type Branch = { id: string; address: string | null; nameEn: string };

/** The offered branch is the one (other than the reservation's own) whose address, else English name, is in the body. */
export function matchAltBranch(html: string, ownBranchId: string, all: Branch[]): Branch | null {
  const others = all.filter((b) => b.id !== ownBranchId);
  for (const key of ['address', 'nameEn'] as const) {
    const hits = others.filter((b) => b[key] && html.includes(escapeHtml(b[key]!)));
    // A name that is part of a longer matched name (e.g. "Myeongdong" in "Myeongdong Central") is not a separate hit.
    const distinct = hits.filter((b) => !hits.some((o) => o !== b && o[key]!.includes(b[key]!)));
    if (distinct.length === 1) return distinct[0]!;
    if (distinct.length > 1) return null; // ambiguous: leave it empty
  }
  return null;
}

/** Brevo: message id → uuid (list filter needs a date window), then uuid → stored html body. */
export async function fetchBrevoBody(
  apiKey: string,
  messageId: string,
  sentAt: Date,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const headers = { 'api-key': apiKey, accept: 'application/json' };
  const from = new Date(sentAt.getTime() - 86_400_000);
  // Brevo rejects an endDate after today (mails sent today failed with 400).
  const to = new Date(Math.min(sentAt.getTime() + 86_400_000, Date.now()));
  const listUrl = `https://api.brevo.com/v3/smtp/emails?messageId=${encodeURIComponent(messageId)}&startDate=${day(from)}&endDate=${day(to)}`;
  const list = await fetchFn(listUrl, { headers });
  if (!list.ok) throw new Error(`Brevo list ${list.status}: ${await list.text()}`);
  const uuid = ((await list.json()) as { transactionalEmails?: Array<{ uuid?: string }> }).transactionalEmails?.[0]?.uuid;
  if (!uuid) return null;
  const content = await fetchFn(`https://api.brevo.com/v3/smtp/emails/${uuid}`, { headers });
  if (!content.ok) throw new Error(`Brevo content ${content.status}: ${await content.text()}`);
  return ((await content.json()) as { body?: string }).body ?? null;
}

export async function backfill(db: Db, apiKey: string, apply: boolean, fetchFn: typeof fetch = fetch) {
  const all = (await db.select().from(branches)).map((b) => ({ id: b.id, address: b.address, nameEn: b.nameI18n.en }));
  const rows = await db
    .select({ id: emailLogs.id, messageId: emailLogs.providerMessageId, sentAt: emailLogs.sentAt, createdAt: emailLogs.createdAt, ownBranchId: reservations.branchId, code: reservations.reservationCode })
    .from(emailLogs)
    .innerJoin(mailTemplates, eq(mailTemplates.id, emailLogs.templateId))
    .innerJoin(reservations, eq(reservations.id, emailLogs.reservationId))
    .where(and(eq(mailTemplates.requiresAltBranch, true), isNull(emailLogs.altBranchId), isNotNull(emailLogs.providerMessageId), eq(emailLogs.provider, 'brevo')));
  const result = { candidates: rows.length, filled: 0, noBody: 0, unmatched: 0, failed: 0 };
  for (const r of rows) {
    try {
      const body = await fetchBrevoBody(apiKey, r.messageId!, r.sentAt ?? r.createdAt, fetchFn);
      if (!body) {
        result.noBody++;
        console.log(`${r.code} ${r.id}: no body at Brevo`);
        continue;
      }
      const alt = matchAltBranch(body, r.ownBranchId, all);
      if (!alt) {
        result.unmatched++;
        console.log(`${r.code} ${r.id}: no single branch found in the body`);
        continue;
      }
      console.log(`${r.code} ${r.id}: ${alt.nameEn}${apply ? '' : ' (dry run)'}`);
      if (apply) await db.update(emailLogs).set({ altBranchId: alt.id }).where(eq(emailLogs.id, r.id));
      result.filled++;
    } catch (err) {
      result.failed++;
      console.log(`${r.code} ${r.id}: ${(err as Error).message}`);
    }
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DATABASE_URL;
  const apiKey = process.env.EMAIL_API_KEY;
  if (!url || !apiKey) throw new Error('DATABASE_URL and EMAIL_API_KEY are required');
  const apply = process.argv.includes('--apply');
  const { db, close } = createDb(url);
  try {
    console.log(JSON.stringify({ apply, ...(await backfill(db, apiKey, apply)) }));
  } finally {
    await close();
  }
}
