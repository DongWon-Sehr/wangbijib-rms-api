import { randomInt } from 'node:crypto';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { ConflictError, ValidationError } from '../../infra/http/errors.js';
import {
  getKstDayOfWeek,
  kstDateTimeToUtc,
  toHHMM,
  type OperatingHoursInput,
} from '../slots/policy.js';

const GUEST_NAME_RE = /^[A-Za-z][A-Za-z .'-]*$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // 31 chars (excludes 0, O, 1, I, L)

// reservation-api.md 1.2: English-only guest name, 2..50 chars after whitespace normalization.
export function normalizeAndValidateGuestName(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (normalized.length < 2 || normalized.length > 50 || !GUEST_NAME_RE.test(normalized)) {
    throw new ValidationError(
      'Guest name must be 2 to 50 English characters (letters, spaces, ., -, \').',
      { field: 'guestName' },
    );
  }
  return normalized;
}

export function normalizeGuestEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateE164Phone(raw: string): string {
  const trimmed = raw.trim();
  if (!E164_RE.test(trimmed)) {
    throw new ValidationError(
      'Phone number must be in strict E.164 format without spaces or hyphens (e.g. +14155550199).',
      { field: 'guestPhone' },
    );
  }
  return trimmed;
}

// data-model.md 3.2: derive ISO 3166-1 alpha-2 from E.164 (+1 distinguishes US/CA); fallback UNKNOWN.
export function deriveGuestCountryCode(e164Phone: string): string {
  const parsed = parsePhoneNumberFromString(e164Phone);
  return parsed?.country ?? 'UNKNOWN';
}

// data-model.md 3.2: WBJ- + 6 CSPRNG chars from 31-char alphabet.
export function generateReservationCode(): string {
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return `WBJ-${suffix}`;
}

export interface SlotBookabilityInput {
  now: Date;
  branchSlug: string;
  reservedDate: string; // YYYY-MM-DD
  slotTime: string; // HH:MM:SS
  bookingCutoffHours: number;
  holidayUsesSundayHours: boolean;
  operatingHours: OperatingHoursInput[];
  isPublicHoliday: boolean;
  defaultCapacity: number | null; // null if slot_time does not exist in slot_defaults
  overrideCapacity: number | null; // null if no override row
  activeBookedCount: number;
}

export function assertSlotBookable(input: SlotBookabilityInput): void {
  const {
    now,
    branchSlug,
    reservedDate,
    slotTime,
    bookingCutoffHours,
    holidayUsesSundayHours,
    operatingHours,
    isPublicHoliday,
    defaultCapacity,
    overrideCapacity,
    activeBookedCount,
  } = input;

  const actualDow = getKstDayOfWeek(reservedDate);
  const effectiveDow = isPublicHoliday && holidayUsesSundayHours ? 0 : actualDow;
  const hours = operatingHours.find((h) => h.dayOfWeek === effectiveDow);
  if (!hours || hours.isClosed) {
    throw new ConflictError('BRANCH_CLOSED', 'The branch is closed on the selected date.', {
      branchSlug,
      reservedDate,
    });
  }

  const hhmm = toHHMM(slotTime);
  if (slotTime < hours.openTime || slotTime > hours.closeTime) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is outside operating hours.', {
      branchSlug,
      reservedDate,
      slotTime: hhmm,
    });
  }
  if (
    hours.breakStartTime &&
    hours.breakEndTime &&
    slotTime >= hours.breakStartTime &&
    slotTime < hours.breakEndTime
  ) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is during break time.', {
      branchSlug,
      reservedDate,
      slotTime: hhmm,
    });
  }

  const slotUtc = kstDateTimeToUtc(reservedDate, slotTime);
  const cutoffMs = bookingCutoffHours * 60 * 60 * 1000;
  if (now.getTime() > slotUtc.getTime() - cutoffMs) {
    throw new ConflictError(
      'CUTOFF_EXCEEDED',
      `Reservations must be made at least ${bookingCutoffHours} hours before the visit time.`,
      { branchSlug, reservedDate, slotTime: hhmm, bookingCutoffHours },
    );
  }

  if (defaultCapacity === null) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is not available.', {
      branchSlug,
      reservedDate,
      slotTime: hhmm,
    });
  }

  const effectiveCapacity = overrideCapacity !== null ? overrideCapacity : defaultCapacity;
  if (effectiveCapacity <= 0 || activeBookedCount >= effectiveCapacity) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is fully booked.', {
      branchSlug,
      reservedDate,
      slotTime: hhmm,
    });
  }
}
