import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConflictError, ValidationError } from '../../infra/http/errors.js';
import { issueManageToken, parseManageToken, verifyManageToken } from '../../infra/http/manage-token.js';
import { sortLockKeys } from '../../infra/lock/advisory-lock.js';
import {
  assertSlotBookable,
  deriveGuestCountryCode,
  generateReservationCode,
  normalizeAndValidateGuestName,
  normalizeGuestEmail,
  validateE164Phone,
} from './policy.js';

const MANAGE_SECRET = 'm'.repeat(32);
const OTHER_SECRET = 'o'.repeat(32);
const SAMPLE_UUID = randomUUID();
const OTHER_UUID = randomUUID();

describe('manage token (HMAC)', () => {
  it('issues, parses, and verifies valid tokens and rejects tampered/stale ones', () => {
    const token = issueManageToken(MANAGE_SECRET, SAMPLE_UUID, 1);
    const parsed = parseManageToken(token);
    expect(parsed).toMatchObject({ reservationId: SAMPLE_UUID, version: 1 });
    expect(verifyManageToken(MANAGE_SECRET, token, SAMPLE_UUID, 1)).toBe(true);

    // Version incremented (e.g. email changed) -> invalid
    expect(verifyManageToken(MANAGE_SECRET, token, SAMPLE_UUID, 2)).toBe(false);
    // Different reservation ID or secret or tampered signature
    expect(verifyManageToken(MANAGE_SECRET, token, OTHER_UUID, 1)).toBe(false);
    expect(verifyManageToken(OTHER_SECRET, token, SAMPLE_UUID, 1)).toBe(false);
    expect(verifyManageToken(MANAGE_SECRET, `${token}a`, SAMPLE_UUID, 1)).toBe(false);
    // Malformed strings
    expect(parseManageToken('')).toBeNull();
    expect(parseManageToken('a.b')).toBeNull();
    expect(parseManageToken('not-uuid.1.sig')).toBeNull();
    expect(parseManageToken(`${Buffer.from(SAMPLE_UUID).toString('base64url')}.0.sig`)).toBeNull();
  });
});

describe('sortLockKeys', () => {
  it('dedupes and sorts keys in strict UTF-8 codepoint order', () => {
    expect(sortLockKeys(['b', 'A', 'a', 'b', 'cust-phone:+1', 'cust-email:a@b.com'])).toEqual([
      'A',
      'a',
      'b',
      'cust-email:a@b.com',
      'cust-phone:+1',
    ]);
  });
});

describe('guest field validation and normalization', () => {
  it('normalizes and validates English guest names', () => {
    expect(normalizeAndValidateGuestName('  Jane   Doe  ')).toBe('Jane Doe');
    expect(normalizeAndValidateGuestName("Mary-Jane O'Brien")).toBe("Mary-Jane O'Brien");
    expect(normalizeAndValidateGuestName('John Smith Jr.')).toBe('John Smith Jr.');

    for (const bad of ['A', '홍길동', 'José García', 'Jane123', '-Jane', 'A'.repeat(51)]) {
      expect(() => normalizeAndValidateGuestName(bad)).toThrow(ValidationError);
    }
  });

  it('normalizes email and validates strict E.164 phone + derives ISO country', () => {
    expect(normalizeGuestEmail('  Jane.Doe@Example.COM ')).toBe('jane.doe@example.com');
    expect(validateE164Phone('+14155550199')).toBe('+14155550199');
    expect(() => validateE164Phone('010-1234-5678')).toThrow(ValidationError);
    expect(() => validateE164Phone('+1 415 555 0199')).toThrow(ValidationError);
    expect(() => validateE164Phone('+012345678')).toThrow(ValidationError);

    expect(deriveGuestCountryCode('+14155550199')).toBe('US');
    expect(deriveGuestCountryCode('+14165550199')).toBe('CA');
    expect(deriveGuestCountryCode('+81312345678')).toBe('JP');
    expect(deriveGuestCountryCode('+821012345678')).toBe('KR');
    expect(deriveGuestCountryCode('+9991234567')).toBe('UNKNOWN');
  });

  it('generates WBJ- codes using the 31-char unambiguous alphabet', () => {
    for (let i = 0; i < 30; i++) {
      expect(generateReservationCode()).toMatch(/^WBJ-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    }
  });
});

describe('assertSlotBookable', () => {
  const hours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek,
    isClosed: dayOfWeek === 1,
    openTime: '11:30:00',
    closeTime: '21:00:00',
    breakStartTime: dayOfWeek === 0 ? null : '14:00:00',
    breakEndTime: dayOfWeek === 0 ? null : '17:00:00',
  }));

  const base = {
    // 2026-12-24 10:00 KST (Thursday)
    now: new Date('2026-12-24T01:00:00.000Z'),
    branchSlug: 'jongno',
    reservedDate: '2026-12-24',
    slotTime: '18:00:00',
    bookingCutoffHours: 6,
    holidayUsesSundayHours: true,
    operatingHours: hours,
    isPublicHoliday: false,
    defaultCapacity: 1,
    overrideCapacity: null,
    activeBookedCount: 0,
  };

  it('allows valid open slot and rejects closed, break, cutoff, and full slots', () => {
    expect(() => assertSlotBookable(base)).not.toThrow();

    // Closed weekday (Monday 2026-12-28) -> BRANCH_CLOSED
    try {
      assertSlotBookable({ ...base, reservedDate: '2026-12-28' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).code).toBe('BRANCH_CLOSED');
    }

    // Break time -> SLOT_FULL
    try {
      assertSlotBookable({ ...base, slotTime: '15:00:00' });
      expect.unreachable();
    } catch (e) {
      expect((e as ConflictError).code).toBe('SLOT_FULL');
    }

    // Within 6h cutoff -> CUTOFF_EXCEEDED
    try {
      assertSlotBookable({ ...base, slotTime: '12:00:00' });
      expect.unreachable();
    } catch (e) {
      expect((e as ConflictError).code).toBe('CUTOFF_EXCEEDED');
    }

    // Already booked -> SLOT_FULL
    try {
      assertSlotBookable({ ...base, activeBookedCount: 1 });
      expect.unreachable();
    } catch (e) {
      expect((e as ConflictError).code).toBe('SLOT_FULL');
    }

    // Public holiday with holidayUsesSundayHours=true -> Sunday hours (no break at 15:00)
    expect(() =>
      assertSlotBookable({
        ...base,
        reservedDate: '2026-12-25',
        slotTime: '15:00:00',
        isPublicHoliday: true,
      }),
    ).not.toThrow();
  });
});
