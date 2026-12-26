import { eq } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { bookingPolicy, paymentProviderSettings } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import { ValidationError } from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { MAX_PUBLIC_PAX } from '../../config/constants.js';
import type { DepositTier } from '../payments/policy.js';
import { PAYPAL_MAX_ADVANCE_DAYS, PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED } from '../payments/providers.js';

export interface BookingPolicy {
  bookingCutoffHours: number;
  modifyCutoffMinutes: number;
  cancelCutoffMinutes: number;
  maxAdvanceDays: number;
  depositTiers: DepositTier[];
}
const FIELDS = ['bookingCutoffHours', 'modifyCutoffMinutes', 'cancelCutoffMinutes', 'maxAdvanceDays', 'depositTiers'] as const;

export const DEPOSIT_TIERS_INVALID = 'DEPOSIT_TIERS_INVALID';
const MAX_DEPOSIT_TIERS = 20;

// jsonb does not keep key order: rebuild each row so before/after compare and render the same way.
const normalizeTiers = (tiers: readonly DepositTier[]): DepositTier[] =>
  tiers.map(({ minPax, maxPax, amountUsd }) => ({ minPax, maxPax, amountUsd })).sort((a, b) => a.minPax - b.minPax);

/** Full-replacement tier table from the console: integers, 1 <= minPax <= maxPax <= 79, $1..$10000, ascending without overlap. */
function assertDepositTiers(tiers: readonly DepositTier[]): void {
  const fail = (message: string, row?: number) => {
    throw new ValidationError(message, { reason: DEPOSIT_TIERS_INVALID, ...(row === undefined ? {} : { row }) });
  };
  if (tiers.length > MAX_DEPOSIT_TIERS) fail(`At most ${MAX_DEPOSIT_TIERS} deposit tiers.`);
  tiers.forEach((t, i) => {
    if (![t.minPax, t.maxPax, t.amountUsd].every(Number.isInteger)) fail(`Deposit tier ${i + 1}: values must be whole numbers.`, i);
    if (t.minPax < 1 || t.maxPax > MAX_PUBLIC_PAX || t.minPax > t.maxPax)
      fail(`Deposit tier ${i + 1}: party sizes must satisfy 1 <= from <= to <= ${MAX_PUBLIC_PAX}.`, i);
    if (t.amountUsd < 1 || t.amountUsd > 10_000) fail(`Deposit tier ${i + 1}: amount must be $1 to $10000.`, i);
    if (i > 0 && t.minPax <= tiers[i - 1]!.maxPax) fail(`Deposit tier ${i + 1}: tiers must be in ascending order without overlap.`, i);
  });
}

/** The one booking-rule row every branch uses (seeded by migration 0028). */
export async function getBookingPolicy(db: Pick<Db, 'select'>): Promise<BookingPolicy> {
  const [row] = await db
    .select({
      bookingCutoffHours: bookingPolicy.bookingCutoffHours,
      modifyCutoffMinutes: bookingPolicy.modifyCutoffMinutes,
      cancelCutoffMinutes: bookingPolicy.cancelCutoffMinutes,
      maxAdvanceDays: bookingPolicy.maxAdvanceDays,
      depositTiers: bookingPolicy.depositTiers,
    })
    .from(bookingPolicy)
    .limit(1);
  if (!row) throw new Error('booking_policy row is missing (migration 0028 seeds it).');
  return { ...row, depositTiers: normalizeTiers(row.depositTiers) };
}

export async function updateBookingPolicy(
  db: Db,
  principal: AdminPrincipal,
  patch: { [K in keyof BookingPolicy]?: BookingPolicy[K] | undefined },
  clock: ClockPort,
  eventBus: AppEventBus,
): Promise<BookingPolicy> {
  if (patch.depositTiers) assertDepositTiers(patch.depositTiers);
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
    before.depositTiers = normalizeTiers(before.depositTiers);

    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const k of FIELDS) {
      const v = k === 'depositTiers' && patch.depositTiers ? normalizeTiers(patch.depositTiers) : patch[k];
      if (v !== undefined && JSON.stringify(v) !== JSON.stringify(before[k])) changes[k] = { before: before[k], after: v };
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
  const { id: _id, updatedAt: _updatedAt, ...policy } = result.policy;
  return policy;
}
