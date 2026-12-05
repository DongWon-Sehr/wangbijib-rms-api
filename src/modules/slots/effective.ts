import { and, asc, eq, gt, gte, inArray, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branchOperatingHours,
  branches,
  publicHolidays,
  reservations,
  slotDefaults,
  slotOverrides,
} from '../../infra/db/schema/index.js';
import { addDaysYmd, getKstDayOfWeek, toHHMM } from './policy.js';

// Shared by GET /admin/slots/effective, admin analytics and the month calendar.
// 7.3 Effective slot capacity (reservation-and-slot-policy.md 4.2: operating hours → override > default)
export interface EffectiveSlot {
  slotTime: string;
  effectiveCapacity: number;
  bookedTeams: number;
  source: 'OVERRIDE' | 'DEFAULT' | 'OPERATING_HOURS';
  reason: string | null;
}

export async function loadEffectiveSlots(
  db: Db,
  branchIds: string[],
  dateFrom: string,
  dateTo: string,
  now: Date,
): Promise<Array<{ branchId: string; date: string; slots: EffectiveSlot[] }>> {
  if (!branchIds.length) return [];
  const [branchRows, hoursRows, holidayRows, defaultRows, overrideRows, bookedRows] = await Promise.all([
    db
      .select({ id: branches.id, holidayUsesSundayHours: branches.holidayUsesSundayHours })
      .from(branches)
      .where(inArray(branches.id, branchIds))
      .orderBy(asc(branches.displayOrder), asc(branches.slug)),
    db.select().from(branchOperatingHours).where(inArray(branchOperatingHours.branchId, branchIds)),
    db
      .select({ holidayDate: publicHolidays.holidayDate })
      .from(publicHolidays)
      .where(
        and(
          eq(publicHolidays.isActive, true),
          gte(publicHolidays.holidayDate, dateFrom),
          lte(publicHolidays.holidayDate, dateTo),
        ),
      ),
    db
      .select()
      .from(slotDefaults)
      .where(inArray(slotDefaults.branchId, branchIds))
      .orderBy(asc(slotDefaults.slotTime)),
    db
      .select()
      .from(slotOverrides)
      .where(
        and(
          inArray(slotOverrides.branchId, branchIds),
          gte(slotOverrides.overrideDate, dateFrom),
          lte(slotOverrides.overrideDate, dateTo),
        ),
      ),
    db
      .select({
        branchId: reservations.branchId,
        date: reservations.reservedDate,
        slotTime: reservations.slotTime,
        count: sql<number>`count(*)::int`,
      })
      .from(reservations)
      .where(
        and(
          inArray(reservations.branchId, branchIds),
          gte(reservations.reservedDate, dateFrom),
          lte(reservations.reservedDate, dateTo),
          or(
            eq(reservations.status, 'CONFIRMED'),
            and(eq(reservations.status, 'PENDING_PAYMENT'), gt(reservations.pendingExpiresAt, now)),
          ),
        ),
      )
      .groupBy(reservations.branchId, reservations.reservedDate, reservations.slotTime),
  ]);

  const holidays = new Set(holidayRows.map((h) => h.holidayDate));
  const hoursByKey = new Map(hoursRows.map((h) => [`${h.branchId}:${h.dayOfWeek}`, h]));
  const overrideByKey = new Map(overrideRows.map((o) => [`${o.branchId}:${o.overrideDate}:${o.slotTime}`, o]));
  const bookedByKey = new Map(bookedRows.map((b) => [`${b.branchId}:${b.date}:${b.slotTime}`, b.count]));

  const span = Math.round((Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86_400_000) + 1;
  const out: Array<{ branchId: string; date: string; slots: EffectiveSlot[] }> = [];
  for (const b of branchRows) {
    const defaults = defaultRows.filter((d) => d.branchId === b.id);
    for (let i = 0; i < span; i++) {
      const date = addDaysYmd(dateFrom, i);
      const dow = holidays.has(date) && b.holidayUsesSundayHours ? 0 : getKstDayOfWeek(date);
      const h = hoursByKey.get(`${b.id}:${dow}`);
      const slots = defaults.map((d): EffectiveSlot => {
        const t = d.slotTime;
        const base = { slotTime: toHHMM(t), bookedTeams: bookedByKey.get(`${b.id}:${date}:${t}`) ?? 0 };
        const inBreak = Boolean(h?.breakStartTime && h.breakEndTime && t >= h.breakStartTime && t < h.breakEndTime);
        if (!h || h.isClosed || t < h.openTime || t > h.closeTime || inBreak) {
          return { ...base, effectiveCapacity: 0, source: 'OPERATING_HOURS', reason: null };
        }
        const ov = overrideByKey.get(`${b.id}:${date}:${t}`);
        return ov
          ? { ...base, effectiveCapacity: ov.capacity, source: 'OVERRIDE', reason: ov.reason }
          : { ...base, effectiveCapacity: d.capacity, source: 'DEFAULT', reason: null };
      });
      out.push({ branchId: b.id, date, slots });
    }
  }
  return out;
}
