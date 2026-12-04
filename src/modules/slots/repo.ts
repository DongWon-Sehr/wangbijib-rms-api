import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branchOperatingHours,
  publicHolidays,
  reservations,
  slotDefaults,
  slotOverrides,
} from '../../infra/db/schema/index.js';

export async function loadBranchAvailabilityData(db: Db, branchId: string, date: string, now: Date) {
  const [operatingHours, holidayRows, defaults, overrides, activeCounts] = await Promise.all([
    db
      .select()
      .from(branchOperatingHours)
      .where(eq(branchOperatingHours.branchId, branchId))
      .orderBy(asc(branchOperatingHours.dayOfWeek)),
    db
      .select({ name: publicHolidays.name })
      .from(publicHolidays)
      .where(and(eq(publicHolidays.holidayDate, date), eq(publicHolidays.isActive, true)))
      .limit(1),
    db
      .select({ slotTime: slotDefaults.slotTime, capacity: slotDefaults.capacity })
      .from(slotDefaults)
      .where(eq(slotDefaults.branchId, branchId))
      .orderBy(asc(slotDefaults.slotTime)),
    db
      .select({ slotTime: slotOverrides.slotTime, capacity: slotOverrides.capacity })
      .from(slotOverrides)
      .where(and(eq(slotOverrides.branchId, branchId), eq(slotOverrides.overrideDate, date))),
    db
      .select({
        slotTime: reservations.slotTime,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(reservations)
      .where(
        and(
          eq(reservations.branchId, branchId),
          eq(reservations.reservedDate, date),
          or(
            eq(reservations.status, 'CONFIRMED'),
            and(eq(reservations.status, 'PENDING_PAYMENT'), gt(reservations.pendingExpiresAt, now)),
          ),
        ),
      )
      .groupBy(reservations.slotTime),
  ]);

  return {
    operatingHours,
    holiday: holidayRows[0] ?? null,
    slotDefaults: defaults,
    slotOverrides: new Map(overrides.map((o) => [o.slotTime, o.capacity])),
    activeReservationCounts: new Map(activeCounts.map((c) => [c.slotTime, c.count])),
  };
}
