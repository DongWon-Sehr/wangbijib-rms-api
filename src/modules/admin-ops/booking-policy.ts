import { eq } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { bookingPolicy, paymentProviderSettings } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import { ValidationError } from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { PAYPAL_MAX_ADVANCE_DAYS, PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED } from '../payments/providers.js';

export interface BookingPolicy {
  bookingCutoffHours: number;
  modifyCutoffMinutes: number;
  cancelCutoffMinutes: number;
  maxAdvanceDays: number;
}
const FIELDS = ['bookingCutoffHours', 'modifyCutoffMinutes', 'cancelCutoffMinutes', 'maxAdvanceDays'] as const;

/** The one booking-rule row every branch uses (seeded by migration 0028). */
export async function getBookingPolicy(db: Pick<Db, 'select'>): Promise<BookingPolicy> {
  const [row] = await db
    .select({
      bookingCutoffHours: bookingPolicy.bookingCutoffHours,
      modifyCutoffMinutes: bookingPolicy.modifyCutoffMinutes,
      cancelCutoffMinutes: bookingPolicy.cancelCutoffMinutes,
      maxAdvanceDays: bookingPolicy.maxAdvanceDays,
    })
    .from(bookingPolicy)
    .limit(1);
  if (!row) throw new Error('booking_policy row is missing (migration 0028 seeds it).');
  return row;
}

export async function updateBookingPolicy(
  db: Db,
  principal: AdminPrincipal,
  patch: { [K in keyof BookingPolicy]?: BookingPolicy[K] | undefined },
  clock: ClockPort,
  eventBus: AppEventBus,
): Promise<BookingPolicy> {
  const now = clock.now();
  const result = await db.transaction(async (tx) => {
    // FOR SHARE waits for a concurrent PayPal switch-on, which re-checks this row after locking the PayPal row.
    const [paypal] = await tx
      .select({ enabled: paymentProviderSettings.enabled })
      .from(paymentProviderSettings)
      .where(eq(paymentProviderSettings.code, 'paypal'))
      .for('share');
    const [before] = await tx.select().from(bookingPolicy).for('update');
    if (!before) throw new Error('booking_policy row is missing (migration 0028 seeds it).');

    const changes: Record<string, { before: number; after: number }> = {};
    for (const k of FIELDS) {
      const v = patch[k];
      if (v !== undefined && v !== before[k]) changes[k] = { before: before[k], after: v };
    }
    const after = { ...before, ...Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.after])) } as typeof before;
    if (paypal?.enabled && changes.maxAdvanceDays && after.maxAdvanceDays > PAYPAL_MAX_ADVANCE_DAYS) {
      throw new ValidationError(`While PayPal takes deposits, the booking window can be at most ${PAYPAL_MAX_ADVANCE_DAYS} days.`, {
        reason: PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED,
        maxAdvanceDays: PAYPAL_MAX_ADVANCE_DAYS,
      });
    }
    if (!Object.keys(changes).length) return { policy: after, changed: false };

    await tx
      .update(bookingPolicy)
      .set({ ...Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.after])), updatedAt: now })
      .where(eq(bookingPolicy.id, true));
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'BOOKING_POLICY_UPDATE',
      targetType: 'BOOKING_POLICY',
      targetId: null,
      targetSummary: '예약 정책 (전 지점 공통)',
      changes,
    });
    return { policy: after, changed: true };
  });

  // Every branch's slots move with the window and cutoff, like a holiday change.
  if (result.changed) eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: now.toISOString() });
  const { bookingCutoffHours, modifyCutoffMinutes, cancelCutoffMinutes, maxAdvanceDays } = result.policy;
  return { bookingCutoffHours, modifyCutoffMinutes, cancelCutoffMinutes, maxAdvanceDays };
}
