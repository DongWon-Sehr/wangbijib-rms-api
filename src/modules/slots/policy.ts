import { MAX_PUBLIC_PAX } from '../../config/constants.js';
import { calcDepositUsd, type DepositTier } from '../payments/policy.js';
import { ConflictError, ValidationError } from '../../infra/http/errors.js';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatKstDate(date: Date): string {
  return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function isValidYmd(ymd: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

export function addDaysYmd(ymd: string, days: number): string {
  const base = new Date(`${ymd}T00:00:00Z`).getTime();
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}

export function getKstDayOfWeek(ymd: string): number {
  // Using 12:00 UTC avoids any timezone boundary shift when reading calendar weekday.
  return new Date(`${ymd}T12:00:00Z`).getUTCDay();
}

export function kstDateTimeToUtc(ymd: string, timeStr: string): Date {
  return new Date(`${ymd}T${timeStr.slice(0, 5)}:00+09:00`);
}

export const toHHMM = (timeStr: string): string => timeStr.slice(0, 5);

export type SlotStatus = 'AVAILABLE' | 'FULL' | 'BREAK_TIME' | 'CLOSED';

export interface OperatingHoursInput {
  dayOfWeek: number;
  isClosed: boolean;
  openTime: string; // HH:MM:SS
  closeTime: string;
  breakStartTime: string | null;
  breakEndTime: string | null;
}

export interface AvailabilityPolicyInput {
  now: Date;
  branchSlug: string;
  date: string;
  pax: number;
  branch: {
    depositTiers: readonly DepositTier[];
    bookingMode: 'ONLINE' | 'WALK_IN_ONLY' | 'HIDDEN';
    maxPax: number;
    bookingCutoffHours: number;
    maxAdvanceDays: number;
  };
  operatingHours: OperatingHoursInput[];
  holiday: { name: string } | null;
  slotDefaults: Array<{ slotTime: string; capacity: number }>;
  slotOverrides: Map<string, number>;
  activeReservationCounts: Map<string, number>;
}

export interface EvaluatedSlot {
  slotTime: string;
  remainingTeams: number;
  status: SlotStatus;
}

export interface AvailabilityResult {
  branchSlug: string;
  date: string;
  pax: number;
  depositRequired: boolean;
  depositAmountUsd: number;
  isPublicHoliday: boolean;
  holidayName: string | null;
  operatingHours: {
    dayOfWeek: number;
    isClosed: boolean;
    openTime: string;
    closeTime: string;
    breakStartTime: string | null;
    breakEndTime: string | null;
  };
  slots: EvaluatedSlot[];
}

// Fails fast before DB slot/reservation queries (data-model.md 5.1, reservation-api.md 4.2).
export function assertAvailabilityPreconditions(
  input: Pick<AvailabilityPolicyInput, 'now' | 'branchSlug' | 'date' | 'pax' | 'branch'>,
): void {
  const { now, branchSlug, date, pax, branch } = input;

  if (!isValidYmd(date)) {
    throw new ValidationError('Invalid date.', { field: 'date', date });
  }
  if (branch.bookingMode === 'WALK_IN_ONLY') {
    throw new ConflictError('BRANCH_CLOSED', 'This branch is walk-in only and does not accept online reservations.', {
      branchSlug,
    });
  }

  const effectiveMaxPax = Math.min(MAX_PUBLIC_PAX, branch.maxPax);
  if (pax < 1 || pax > effectiveMaxPax) {
    throw new ValidationError(
      `Party size must be between 1 and ${effectiveMaxPax}.`,
      { maxPax: effectiveMaxPax, pax },
      'MAX_PAX_EXCEEDED',
    );
  }

  const todayKst = formatKstDate(now);
  const maxDate = addDaysYmd(todayKst, branch.maxAdvanceDays);
  if (date < todayKst || date > maxDate) {
    throw new ValidationError(
      'Requested date is outside the allowed booking range.',
      { minDate: todayKst, maxDate, date },
      'DATE_OUT_OF_RANGE',
    );
  }
}

// Pure availability evaluation (data-model.md 5.1, reservation-api.md 4.2).
export function evaluateAvailability(input: AvailabilityPolicyInput): AvailabilityResult {
  const { now, branchSlug, date, pax, branch, holiday } = input;
  assertAvailabilityPreconditions({ now, branchSlug, date, pax, branch });

  const actualDow = getKstDayOfWeek(date);
  const effectiveDow = holiday ? 0 : actualDow;
  const hours = input.operatingHours.find((h) => h.dayOfWeek === effectiveDow);
  if (!hours) {
    throw new Error(`Missing operating hours for dayOfWeek=${effectiveDow} on branch=${branchSlug}`);
  }

  const cutoffMs = branch.bookingCutoffHours * 60 * 60 * 1000;
  const slots: EvaluatedSlot[] = [];

  if (!hours.isClosed) {
    for (const def of input.slotDefaults) {
      const t = def.slotTime;
      if (t < hours.openTime || t > hours.closeTime) continue;

      if (hours.breakStartTime && hours.breakEndTime && t >= hours.breakStartTime && t < hours.breakEndTime) {
        slots.push({ slotTime: toHHMM(t), remainingTeams: 0, status: 'BREAK_TIME' });
        continue;
      }

      const slotUtc = kstDateTimeToUtc(date, t);
      if (now.getTime() > slotUtc.getTime() - cutoffMs) {
        slots.push({ slotTime: toHHMM(t), remainingTeams: 0, status: 'CLOSED' });
        continue;
      }

      const effectiveCapacity = input.slotOverrides.has(t) ? input.slotOverrides.get(t)! : def.capacity;
      if (effectiveCapacity <= 0) {
        slots.push({ slotTime: toHHMM(t), remainingTeams: 0, status: 'CLOSED' });
        continue;
      }

      const booked = input.activeReservationCounts.get(t) ?? 0;
      const remaining = Math.max(0, effectiveCapacity - booked);
      slots.push({
        slotTime: toHHMM(t),
        remainingTeams: remaining,
        status: remaining > 0 ? 'AVAILABLE' : 'FULL',
      });
    }
  }

  const depositAmountUsd = calcDepositUsd(pax, branch.depositTiers);
  return {
    branchSlug,
    date,
    pax,
    depositRequired: depositAmountUsd > 0,
    depositAmountUsd,
    isPublicHoliday: Boolean(holiday),
    holidayName: holiday?.name ?? null,
    operatingHours: {
      dayOfWeek: hours.dayOfWeek,
      isClosed: hours.isClosed,
      openTime: toHHMM(hours.openTime),
      closeTime: toHHMM(hours.closeTime),
      breakStartTime: hours.breakStartTime ? toHHMM(hours.breakStartTime) : null,
      breakEndTime: hours.breakEndTime ? toHHMM(hours.breakEndTime) : null,
    },
    slots,
  };
}
