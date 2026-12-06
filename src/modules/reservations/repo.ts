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

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export async function findVisibleBranchInTx(tx: Tx, slug: string) {
  const [branch] = await tx
    .select()
    .from(branches)
    .where(and(eq(branches.slug, slug), ne(branches.bookingMode, 'HIDDEN')))
    .limit(1);
  return branch ?? null;
}

export async function findCustomerActiveReservations(
  tx: Tx,
  normalizedEmail: string,
  e164Phone: string,
  now: Date,
) {
  return tx
    .select({
      id: reservations.id,
      status: reservations.status,
    })
    .from(reservations)
    .where(
      and(
        or(
          sql`LOWER(${reservations.guestEmail}) = ${normalizedEmail}`,
          eq(reservations.guestPhone, e164Phone),
        ),
        or(
          and(eq(reservations.status, 'CONFIRMED'), gt(reservations.reservedAt, now)),
          and(eq(reservations.status, 'PENDING_PAYMENT'), gt(reservations.pendingExpiresAt, now)),
        ),
      ),
    );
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
