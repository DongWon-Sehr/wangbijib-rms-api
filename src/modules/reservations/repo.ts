import { and, asc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  branchOperatingHours,
  publicHolidays,
  reservations,
  slotDefaults,
  slotOverrides,
} from '../../infra/db/schema/index.js';
import { ConflictError } from '../../infra/http/errors.js';
import { customerEmailLockKey, customerPhoneLockKey } from '../../infra/lock/advisory-lock.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export async function findVisibleBranchInTx(tx: Tx, slug: string) {
  const [branch] = await tx
    .select()
    .from(branches)
    .where(and(eq(branches.slug, slug), ne(branches.bookingMode, 'HIDDEN')))
    .limit(1);
  // Booking rules are shared by every branch (booking_policy).
  return branch ? { ...branch, ...(await getBookingPolicy(tx)) } : null;
}

// Upcoming active = CONFIRMED with a future visit, or a PENDING_PAYMENT hold not yet expired.
export const upcomingActive = (now: Date) =>
  or(
    and(eq(reservations.status, 'CONFIRMED'), gt(reservations.reservedAt, now)),
    and(eq(reservations.status, 'PENDING_PAYMENT'), gt(reservations.pendingExpiresAt, now)),
  );

export async function findCustomerActiveReservations(
  tx: Tx,
  normalizedEmail: string,
  e164Phone: string,
  now: Date,
) {
  // Blank contacts (legacy rows) never identify a guest.
  const sameGuest = [
    normalizedEmail ? sql`LOWER(${reservations.guestEmail}) = ${normalizedEmail}` : undefined,
    e164Phone ? eq(reservations.guestPhone, e164Phone) : undefined,
  ].filter((c) => c !== undefined);
  if (!sameGuest.length) return [];
  return tx
    .select({
      id: reservations.id,
      status: reservations.status,
    })
    .from(reservations)
    .where(and(or(...sameGuest), upcomingActive(now)));
}

export const customerLockKeys = (normalizedEmail: string, e164Phone: string) => [
  ...(normalizedEmail ? [customerEmailLockKey(normalizedEmail)] : []),
  ...(e164Phone ? [customerPhoneLockKey(e164Phone)] : []),
];

/**
 * One upcoming active reservation per guest (same email or phone) — staff create/edit/restore/email fix and
 * customer email change. Caller must already hold customerLockKeys (sorted together with any slot keys).
 */
export async function assertNoOtherActiveReservation(
  tx: Tx,
  guest: { email: string; phone: string },
  now: Date,
  excludeReservationId?: string,
): Promise<void> {
  const others = (await findCustomerActiveReservations(tx, guest.email, guest.phone, now)).filter(
    (r) => r.id !== excludeReservationId,
  );
  if (others.length) {
    throw new ConflictError(
      'ACTIVE_RESERVATION_EXISTS',
      'An upcoming active reservation already exists for this email or phone number.',
    );
  }
}

export async function expirePendingReservations(tx: Tx, ids: string[], now: Date) {
  if (!ids.length) return;
  await tx
    .update(reservations)
    .set({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      pendingExpiresAt: null,
      updatedAt: now,
    })
    .where(inArray(reservations.id, ids));
}

export async function loadSingleSlotBookabilityData(
  tx: Tx,
  branchId: string,
  reservedDate: string,
  slotTimeSec: string,
  now: Date,
  // A resumed pending hold must not count against its own slot.
  excludeReservationId?: string,
) {
  const [operatingHours, holidayRows, defaultRows, overrideRows, countRows] = await Promise.all([
    tx
      .select()
      .from(branchOperatingHours)
      .where(eq(branchOperatingHours.branchId, branchId))
      .orderBy(asc(branchOperatingHours.dayOfWeek)),
    tx
      .select({ holidayDate: publicHolidays.holidayDate })
      .from(publicHolidays)
      .where(and(eq(publicHolidays.holidayDate, reservedDate), eq(publicHolidays.isActive, true)))
      .limit(1),
    tx
      .select({ capacity: slotDefaults.capacity })
      .from(slotDefaults)
      .where(and(eq(slotDefaults.branchId, branchId), eq(slotDefaults.slotTime, slotTimeSec)))
      .limit(1),
    tx
      .select({ capacity: slotOverrides.capacity })
      .from(slotOverrides)
      .where(
        and(
          eq(slotOverrides.branchId, branchId),
          eq(slotOverrides.overrideDate, reservedDate),
          eq(slotOverrides.slotTime, slotTimeSec),
        ),
      )
      .limit(1),
    tx
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(reservations)
      .where(
        and(
          eq(reservations.branchId, branchId),
          eq(reservations.reservedDate, reservedDate),
          eq(reservations.slotTime, slotTimeSec),
          excludeReservationId ? ne(reservations.id, excludeReservationId) : undefined,
          or(
            eq(reservations.status, 'CONFIRMED'),
            and(eq(reservations.status, 'PENDING_PAYMENT'), gt(reservations.pendingExpiresAt, now)),
          ),
        ),
      ),
  ]);

  return {
    operatingHours,
    isPublicHoliday: holidayRows.length > 0,
    defaultCapacity: defaultRows[0]?.capacity ?? null,
    overrideCapacity: overrideRows[0]?.capacity ?? null,
    activeBookedCount: countRows[0]?.count ?? 0,
  };
}
