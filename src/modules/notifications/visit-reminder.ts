import { and, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { VISIT_REMINDER_KST_TIME } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { branches, reservations } from '../../infra/db/schema/index.js';
import { deadlineForDisplay, owedDepositDeadline } from '../payments/policy.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import { addDaysYmd, formatKstDate, kstDateTimeToUtc } from '../slots/policy.js';
import { triggerOutboxImmediate } from './outbox.js';
import { enqueueReservationEventNotifications, loadSystemTemplate, type NotificationRuntimeConfig } from './service.js';

// Not yet reminded for the current visit date (a changed date is eligible again).
const notRemindedForVisit = or(
  isNull(reservations.reminderSentDate),
  ne(reservations.reminderSentDate, reservations.reservedDate),
);

/**
 * Day-before visit reminder (VISIT_REMINDER): from VISIT_REMINDER_KST_TIME on the day before, each CONFIRMED
 * reservation visiting tomorrow gets one mail, unless it was booked or its date was changed today (KST). Runs hourly; claiming reminder_sent_date in the same transaction
 * as the outbox insert keeps it to one mail even with overlapping runs.
 */
export async function sendVisitRemindersJob(db: Db, cfg: NotificationRuntimeConfig, limit = 200): Promise<{ sent: number }> {
  const now = cfg.outbox.clock.now();
  const today = formatKstDate(now);
  if (now < kstDateTimeToUtc(today, VISIT_REMINDER_KST_TIME)) return { sent: 0 };
  // Turned off in the console: claim nothing, so switching it back on the same day still reminds tomorrow's guests.
  if (!(await loadSystemTemplate(db, 'VISIT_REMINDER'))) return { sent: 0 };

  const todayStart = kstDateTimeToUtc(today, '00:00');
  const due = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        eq(reservations.status, 'CONFIRMED'),
        eq(reservations.reservedDate, addDaysYmd(today, 1)),
        isNull(reservations.anonymizedAt),
        ne(reservations.guestEmail, ''),
        notRemindedForVisit,
        // Booked or moved to tomorrow today: the guest just got the confirmation / change mail.
        lt(reservations.createdAt, todayStart),
        sql`NOT EXISTS (SELECT 1 FROM activity_logs al WHERE al.target_type = 'RESERVATION' AND al.target_id = ${reservations.id}::text AND al.action = 'RESERVATION_UPDATE' AND al.changes_json ? 'reservedDate' AND al.created_at >= ${todayStart.toISOString()}::timestamptz)`,
      ),
    )
    .limit(limit);

  let sent = 0;
  for (const { reservation, branch } of due) {
    await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(reservations)
        .set({ reminderSentDate: reservation.reservedDate })
        .where(and(eq(reservations.id, reservation.id), notRemindedForVisit))
        .returning({ id: reservations.id });
      if (!claimed) return;
      await enqueueReservationEventNotifications(tx, cfg, {
        reservation,
        branch,
        emailTemplate: 'VISIT_REMINDER',
        sendTelegram: false,
      });
      sent += 1;
    });
  }
  if (sent > 0) triggerOutboxImmediate(cfg.outbox);
  return { sent };
}

/**
 * Deposit request reminder (DEPOSIT_REQUESTED sent again): a DEPOSIT_PENDING reservation still owing its deposit gets one
 * reminder from VISIT_REMINDER_KST_TIME on the day before its last payment day (the KST date of its deadline,
 * deposit_due_at; imported rows: D-3, so from D-4), or later until the deadline if that run was missed. Skipped while
 * the first payment-link mail is under 24 hours old. Staff-requested deposits (1-hour deadline) get none.
 * The outbox request key (per visit date) keeps it to one mail even with overlapping runs.
 */
export async function sendLegacyDepositRemindersJob(db: Db, cfg: NotificationRuntimeConfig, limit = 200): Promise<{ sent: number }> {
  const now = cfg.outbox.clock.now();
  if (!(await loadSystemTemplate(db, 'DEPOSIT_REQUESTED'))) return { sent: 0 };

  const due = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        eq(reservations.status, 'CONFIRMED'),
        eq(reservations.depositStatus, 'DEPOSIT_PENDING'),
        // Imported rows only: a staff request has a 1-hour deadline and no reminder (payment-and-deposit-policy.md 3.6).
        sql`position(${LEGACY_PRIVATE_NOTE_MARKER} in coalesce(${reservations.privateNotes}, '')) > 0`,
        sql`${reservations.depositDueAt} > ${now.toISOString()}::timestamptz`,
        sql`${reservations.depositDueAt} <= ${new Date(now.getTime() + 3 * 86_400_000).toISOString()}::timestamptz`,
        isNull(reservations.anonymizedAt),
        ne(reservations.guestEmail, ''),
        // A staff party-size request is open: its own mail asked for the new amount, the old one can no longer be paid.
        sql`NOT EXISTS (SELECT 1 FROM reservation_payments rp WHERE rp.reservation_id = ${reservations.id} AND rp.payment_kind = 'INCREMENTAL' AND rp.status = 'CREATED' AND rp.raw_payload->>'requestedBy' = 'STAFF')`,
        sql`NOT EXISTS (SELECT 1 FROM outbox_jobs oj WHERE oj.request_key = 'legacy-deposit-reminder:' || ${reservations.id} || ':' || ${reservations.reservedDate})`,
        sql`NOT EXISTS (SELECT 1 FROM outbox_jobs oj WHERE oj.request_key = 'legacy-deposit-pending:' || ${reservations.id} AND oj.created_at > ${new Date(now.getTime() - 86_400_000).toISOString()}::timestamptz)`,
      ),
    )
    .limit(limit);

  let sent = 0;
  for (const { reservation, branch } of due) {
    const lastDay = formatKstDate(deadlineForDisplay(owedDepositDeadline(reservation)));
    if (now < kstDateTimeToUtc(addDaysYmd(lastDay, -1), VISIT_REMINDER_KST_TIME)) continue;
    await enqueueReservationEventNotifications(db, cfg, {
      reservation,
      branch,
      emailTemplate: 'DEPOSIT_REQUESTED',
      emailRequestKey: `legacy-deposit-reminder:${reservation.id}:${reservation.reservedDate}`,
    });
    sent += 1;
  }
  if (sent > 0) triggerOutboxImmediate(cfg.outbox);
  return { sent };
}
