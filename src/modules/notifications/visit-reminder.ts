import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { VISIT_REMINDER_KST_TIME } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { branches, reservations } from '../../infra/db/schema/index.js';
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
 * reservation visiting tomorrow gets one mail. Runs hourly; claiming reminder_sent_date in the same transaction
 * as the outbox insert keeps it to one mail even with overlapping runs.
 */
export async function sendVisitRemindersJob(db: Db, cfg: NotificationRuntimeConfig, limit = 200): Promise<{ sent: number }> {
  const now = cfg.outbox.clock.now();
  const today = formatKstDate(now);
  if (now < kstDateTimeToUtc(today, VISIT_REMINDER_KST_TIME)) return { sent: 0 };
  // Turned off in the console: claim nothing, so switching it back on the same day still reminds tomorrow's guests.
  if (!(await loadSystemTemplate(db, 'VISIT_REMINDER'))) return { sent: 0 };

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
