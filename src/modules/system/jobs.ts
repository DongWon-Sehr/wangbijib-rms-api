import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { ABANDONED_HOLD_RETENTION_DAYS, PAYER_RETENTION_DAYS, PII_RETENTION_DAYS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import {
  activityLogs,
  adminSessions,
  adminUsers,
  emailLogs,
  idempotencyKeys,
  legacyReservationPayments,
  outboxJobs,
  reservationPayments,
  reservations,
  telegramLogs,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { TelegramNotifierPort } from '../../ports/telegram.port.js';
import { syncPublicHolidaysFromApi } from '../admin-ops/service.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { sendSystemAlertTelegram } from '../notifications/outbox.js';
import { consoleUserApprovalLine, escapeHtml } from '../notifications/templates.js';
import type { Tx } from '../reservations/repo.js';
import { addDaysYmd, formatKstDate, kstDateTimeToUtc } from '../slots/policy.js';

// Daily maintenance jobs (backend-architecture.md 6.2). Every job selects "due and not yet processed"
// rows, so running it more often than daily (or right after a restart) is harmless.

const DAY_MS = 86_400_000;
export const MASKED = 'MASKED';
export const MASKED_EMAIL = 'masked@deleted.local';

// cleanup-expired-sessions: sessions revoked/expired 30+ days ago and expired idempotency keys.
export async function cleanupExpiredSessionsJob(db: Db, clock: ClockPort) {
  const now = clock.now();
  const cutoff = new Date(now.getTime() - 30 * DAY_MS);
  const sessions = await db
    .delete(adminSessions)
    .where(
      or(
        lt(adminSessions.revokedAt, cutoff),
        lt(adminSessions.expiresAt, cutoff),
        lt(adminSessions.absoluteExpiresAt, cutoff),
      ),
    )
    .returning({ id: adminSessions.id });
  const keys = await db
    .delete(idempotencyKeys)
    .where(lte(idempotencyKeys.expiresAt, now))
    .returning({ key: idempotencyKeys.expiresAt });
  return { deletedSessions: sessions.length, deletedIdempotencyKeys: keys.length };
}

export const PENDING_REMINDER_EVENT = 'USER_PENDING_REMINDER';
export const AUTO_REJECT_REASON = '가입 승인 기한 만료(30일)';

// purge-rejected-users (security-rbac-and-privacy-policy.md 1.2).
export async function purgeRejectedUsersJob(
  db: Db,
  clock: ClockPort,
  telegram: TelegramNotifierPort,
  consoleOrigin?: string,
) {
  const now = clock.now();
  const day7 = new Date(now.getTime() - 7 * DAY_MS);

  // ① 7-day reminder: accounts that crossed the 7-day mark since the previous reminder (once per account).
  const [last] = await db
    .select({ at: telegramLogs.createdAt })
    .from(telegramLogs)
    .where(and(eq(telegramLogs.eventType, PENDING_REMINDER_EVENT), inArray(telegramLogs.status, ['SENT', 'SKIPPED'])))
    .orderBy(desc(telegramLogs.createdAt))
    .limit(1);
  const remindConds = [eq(adminUsers.approvalStatus, 'PENDING'), lte(adminUsers.createdAt, day7)];
  if (last) remindConds.push(gt(adminUsers.createdAt, new Date(last.at.getTime() - 7 * DAY_MS)));
  const toRemind = await db
    .select({ name: adminUsers.name, email: adminUsers.email, createdAt: adminUsers.createdAt })
    .from(adminUsers)
    .where(and(...remindConds));
  if (toRemind.length) {
    const lines = toRemind.map(
      (u) => `- ${escapeHtml(u.name)} (${escapeHtml(u.email ?? '이메일 미확인')}) · 신청 ${formatKstDate(u.createdAt)}`,
    );
    await sendSystemAlertTelegram(
      { db, telegram, clock },
      PENDING_REMINDER_EVENT,
      `[어드민] 가입 신청 - 7일째 승인대기 (${toRemind.length}명)\n${lines.join('\n')}\n30일 경과 시 자동 거절됩니다.\n${consoleUserApprovalLine(consoleOrigin)}`,
      'HTML',
    );
  }

  // ② 30-day auto reject.
  const rejected = await db
    .update(adminUsers)
    .set({ approvalStatus: 'REJECTED', rejectedReason: AUTO_REJECT_REASON, rejectedAt: now, updatedAt: now })
    .where(
      and(eq(adminUsers.approvalStatus, 'PENDING'), lte(adminUsers.createdAt, new Date(now.getTime() - 30 * DAY_MS))),
    )
    .returning({ id: adminUsers.id, name: adminUsers.name, email: adminUsers.email });
  for (const u of rejected) {
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'USER_REJECT',
      targetType: 'ADMIN_USER',
      targetId: u.id,
      targetSummary: `${u.name} (${u.email ?? 'no-email'})`,
      changes: { approvalStatus: { before: 'PENDING', after: 'REJECTED' } },
      details: AUTO_REJECT_REASON,
    });
  }

  // ③ REJECTED for 90+ days: mask audit PII, then hard delete (oauth accounts/sessions cascade).
  const stale = await db
    .select({ id: adminUsers.id })
    .from(adminUsers)
    .where(and(eq(adminUsers.approvalStatus, 'REJECTED'), lt(adminUsers.rejectedAt, new Date(now.getTime() - 90 * DAY_MS))));
  for (const u of stale) {
    await db.transaction(async (tx) => {
      await tx
        .update(activityLogs)
        .set({ actorEmail: MASKED_EMAIL, actorName: MASKED })
        .where(eq(activityLogs.actorId, u.id));
      await tx
        .update(activityLogs)
        .set({ targetSummary: MASKED })
        .where(and(eq(activityLogs.targetType, 'ADMIN_USER'), eq(activityLogs.targetId, u.id)));
      // approved_by self-references are ON DELETE SET NULL.
      await tx.delete(adminUsers).where(eq(adminUsers.id, u.id));
      await writeActivityLog(tx, {
        actorType: 'SYSTEM',
        action: 'PII_ANONYMIZE',
        targetType: 'ADMIN_USER',
        targetId: u.id,
        targetSummary: MASKED,
        details: 'REJECTED account deleted after 90 days',
      });
    });
  }

  return { reminded: toRemind.length, autoRejected: rejected.length, deleted: stale.length };
}

const PII_KEYS = new Set(['guest_name', 'guest_email', 'guest_phone', 'notes', 'guestName', 'guestEmail', 'guestPhone']);
// PayPal payloads keep transaction ids/amounts; payer identity and addresses are dropped (policy 4.3).
const PAYMENT_PII_KEYS = new Set(['payer', 'shipping', 'email_address', 'name', 'address', 'phone', 'payee']);

export function maskKeys(value: unknown, keys: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => maskKeys(v, keys));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, keys.has(k) ? '[MASKED]' : maskKeys(v, keys)]),
    );
  }
  return value;
}

// Masks guest PII in the audit rows of these reservations (and their payments); the rows themselves stay.
export async function maskReservationActivityLogs(
  tx: Tx,
  rows: { id: string; guestName: string }[],
  paymentIds: string[],
): Promise<void> {
  if (!rows.length) return;
  const ids = rows.map((r) => r.id);
  for (const r of rows) {
    // Summaries may embed the guest name.
    if (r.guestName && r.guestName !== MASKED) {
      await tx
        .update(activityLogs)
        .set({ targetSummary: sql`replace(${activityLogs.targetSummary}, ${r.guestName}, ${MASKED})` })
        .where(and(eq(activityLogs.targetType, 'RESERVATION'), eq(activityLogs.targetId, r.id)));
    }
  }
  const logs = await tx
    .select({ id: activityLogs.id, changesJson: activityLogs.changesJson })
    .from(activityLogs)
    .where(and(eq(activityLogs.targetType, 'RESERVATION'), inArray(activityLogs.targetId, ids)));
  for (const l of logs) {
    const masked = maskKeys(l.changesJson, PII_KEYS) as Record<string, unknown>;
    if (JSON.stringify(masked) !== JSON.stringify(l.changesJson)) {
      await tx.update(activityLogs).set({ changesJson: masked }).where(eq(activityLogs.id, l.id));
    }
  }
  // Guest-acted rows carry the guest's own email, name and IP (reservation and payment targets).
  await tx
    .update(activityLogs)
    .set({ actorEmail: MASKED_EMAIL, actorName: MASKED, ip: null })
    .where(
      and(
        eq(activityLogs.actorType, 'GUEST'),
        or(
          and(eq(activityLogs.targetType, 'RESERVATION'), inArray(activityLogs.targetId, ids)),
          paymentIds.length
            ? and(eq(activityLogs.targetType, 'PAYMENT'), inArray(activityLogs.targetId, paymentIds))
            : undefined,
        ),
      ),
    );
}

// Hard-deletes reservations and their rows: outbox_jobs has no FK; email_logs would be SET NULL and keep orphan PII;
// reservation_payments is ON DELETE RESTRICT; telegram_logs and reservation_reads cascade. Callers check money first.
// A linked legacy charge is real money and stays: it becomes a branch-only (직접 입력) row with the visit date and pax.
export async function deleteReservationRows(tx: Tx, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await tx.delete(outboxJobs).where(inArray(outboxJobs.reservationId, ids));
  await tx.delete(emailLogs).where(inArray(emailLogs.reservationId, ids));
  await tx.delete(reservationPayments).where(inArray(reservationPayments.reservationId, ids));
  await tx
    .update(legacyReservationPayments)
    .set({ reservationId: null, matchMethod: 'manual', visitDate: sql`${reservations.reservedDate}`, pax: sql`${reservations.pax}`, updatedAt: new Date() })
    .from(reservations)
    .where(and(inArray(legacyReservationPayments.reservationId, ids), eq(legacyReservationPayments.reservationId, reservations.id)));
  await tx.delete(reservations).where(inArray(reservations.id, ids));
}

// anonymize-old-pii (security-rbac-and-privacy-policy.md 4.2): visits older than PII_RETENTION_DAYS (KST).
export async function anonymizeOldPiiJob(db: Db, clock: ClockPort, batchSize = 500) {
  const now = clock.now();
  const cutoff = addDaysYmd(formatKstDate(now), -PII_RETENTION_DAYS);
  let total = 0;
  for (;;) {
    const due = await db
      .select({ id: reservations.id, guestName: reservations.guestName })
      .from(reservations)
      .where(and(lt(reservations.reservedDate, cutoff), isNull(reservations.anonymizedAt)))
      .limit(batchSize);
    if (!due.length) break;
    const ids = due.map((r) => r.id);
    await db.transaction(async (tx) => {
      await tx
        .update(reservations)
        .set({
          guestName: MASKED,
          guestEmail: MASKED_EMAIL,
          guestPhone: '',
          notes: null,
          manageTokenVersion: sql`${reservations.manageTokenVersion} + 1`,
          anonymizedAt: now,
          updatedAt: now,
        })
        .where(inArray(reservations.id, ids));
      await tx
        .update(emailLogs)
        .set({ recipientEmail: MASKED_EMAIL })
        .where(inArray(emailLogs.reservationId, ids));
      for (const r of due) {
        // Subjects may embed the guest name.
        if (r.guestName && r.guestName !== MASKED) {
          await tx
            .update(emailLogs)
            .set({ subject: sql`replace(${emailLogs.subject}, ${r.guestName}, ${MASKED})` })
            .where(eq(emailLogs.reservationId, r.id));
        }
      }
      const pays = await tx
        .select({ id: reservationPayments.id, rawPayload: reservationPayments.rawPayload })
        .from(reservationPayments)
        .where(inArray(reservationPayments.reservationId, ids));
      await maskReservationActivityLogs(tx, due, pays.map((p) => p.id));
      for (const p of pays) {
        if (!p.rawPayload) continue;
        await tx
          .update(reservationPayments)
          .set({ rawPayload: maskKeys(p.rawPayload, PAYMENT_PII_KEYS) as Record<string, unknown> })
          .where(eq(reservationPayments.id, p.id));
      }
    });
    total += ids.length;
    if (due.length < batchSize) break;
  }
  // Legacy charges a person or the importer has settled (linked, branch set, excluded); an unmapped one keeps its payer until then.
  const c = legacyReservationPayments;
  const payerCutoff = addDaysYmd(formatKstDate(now), -PAYER_RETENTION_DAYS);
  const charges = await db
    .update(c)
    .set({
      customerName: sql`CASE WHEN ${c.customerName} IS NULL THEN NULL ELSE ${MASKED} END`,
      customerEmail: sql`CASE WHEN ${c.customerEmail} IS NULL THEN NULL ELSE ${MASKED_EMAIL} END`,
      updatedAt: now,
    })
    .where(
      and(
        sql`(${c.reservationId} IS NOT NULL OR ${c.branchId} IS NOT NULL OR ${c.excluded})`,
        sql`(${c.customerName} <> ${MASKED} OR ${c.customerEmail} <> ${MASKED_EMAIL})`,
        sql`COALESCE((SELECT r.reserved_date FROM reservations r WHERE r.id = ${c.reservationId}), ${c.visitDate}, (${c.chargedAt} AT TIME ZONE 'Asia/Seoul')::date) < ${payerCutoff}::date`,
      ),
    )
    .returning({ id: c.id });
  if (total || charges.length) {
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'PII_ANONYMIZE',
      targetType: 'SYSTEM_BATCH',
      targetId: 'anonymize-old-pii',
      details: `reservations=${total} cutoff<${cutoff} legacyCharges=${charges.length} cutoff<${payerCutoff}`,
    });
  }
  return { anonymized: total };
}

// sync-public-holidays: once per KST month after the 1st 05:00 (current + next year); missed runs catch up.
export async function syncPublicHolidaysJob(
  db: Db,
  serviceKey: string | undefined,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  if (!serviceKey) return { skipped: 'DATA_GO_KR_SERVICE_KEY not configured' as const };
  const now = clock.now();
  const today = formatKstDate(now);
  const monthStart = kstDateTimeToUtc(`${today.slice(0, 7)}-01`, '05:00');
  if (now < monthStart) return { skipped: 'before 05:00 KST on the 1st' as const };
  const [done] = await db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(
      and(
        eq(activityLogs.action, 'HOLIDAY_SYNC'),
        eq(activityLogs.actorType, 'SYSTEM'),
        eq(activityLogs.status, 'SUCCESS'),
        gte(activityLogs.createdAt, monthStart),
      ),
    )
    .limit(1);
  if (done) return { skipped: 'already synced this month' as const };
  const year = Number(today.slice(0, 4));
  const results = [];
  for (const y of [year, year + 1]) {
    results.push(await syncPublicHolidaysFromApi(db, serviceKey, y, clock, eventBus));
  }
  return { synced: results.reduce((s, r) => s + r.syncedCount, 0) };
}

// purge-abandoned-holds: EXPIRED holds (deposit checkout never completed) older than ABANDONED_HOLD_RETENTION_DAYS.
// Never purged: rows whose payment ever got an authorization or left CREATED/EXPIRED (money moved or was held),
// and rows linked by a branch transfer. activity_logs (text target ids, audit trail) and webhook_events are kept.
export async function purgeAbandonedHoldsJob(
  db: Db,
  clock: ClockPort,
  logger?: Pick<FastifyBaseLogger, 'info'>,
  batchSize = 500,
) {
  const now = clock.now();
  const cutoff = new Date(now.getTime() - ABANDONED_HOLD_RETENTION_DAYS * DAY_MS);
  let total = 0;
  for (;;) {
    const due = await db
      .select({ id: reservations.id })
      .from(reservations)
      .where(
        and(
          eq(reservations.status, 'EXPIRED'),
          lt(reservations.updatedAt, cutoff),
          isNull(reservations.transferredFromReservationId),
          sql`NOT EXISTS (SELECT 1 FROM ${reservations} t WHERE t.transferred_from_reservation_id = ${reservations.id})`,
          sql`NOT EXISTS (SELECT 1 FROM ${reservationPayments} p WHERE p.reservation_id = ${reservations.id}
            AND (p.authorization_id IS NOT NULL OR p.status NOT IN ('CREATED', 'EXPIRED')))`,
        ),
      )
      .limit(batchSize);
    if (!due.length) break;
    const ids = due.map((r) => r.id);
    // reservation_payments here are unpaid CREATED/EXPIRED orders.
    await db.transaction((tx) => deleteReservationRows(tx, ids));
    total += ids.length;
    if (due.length < batchSize) break;
  }
  if (total > 0) {
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'RESERVATION_PURGE',
      targetType: 'RESERVATION',
      targetSummary: `결제 미완료 임시 점유 ${total}건 삭제 (${ABANDONED_HOLD_RETENTION_DAYS}일 경과)`,
      changes: { purged: total, cutoff: cutoff.toISOString() },
    });
  }
  logger?.info(
    { job: 'purge-abandoned-holds', purged: total, cutoff: cutoff.toISOString() },
    'purged abandoned pending holds',
  );
  return { purged: total };
}
