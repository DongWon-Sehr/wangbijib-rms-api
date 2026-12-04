import { describe, expect, it } from 'vitest';
import { calcDepositUsd } from '../../config/constants.js';
import {
  issueBookingSessionToken,
  verifyBookingSessionToken,
} from '../../infra/http/booking-session.js';
import { ConflictError, ValidationError } from '../../infra/http/errors.js';
import { evaluateAvailability, type AvailabilityPolicyInput } from './policy.js';

const SECRET = 'test-secret-key-at-least-32-characters-long';

function baseHours() {
  return Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek,
    isClosed: false,
    openTime: '11:30:00',
    closeTime: '21:00:00',
    breakStartTime: dayOfWeek === 0 ? null : '14:00:00',
    breakEndTime: dayOfWeek === 0 ? null : '17:00:00',
  }));
}

function baseInput(overrides: Partial<AvailabilityPolicyInput> = {}): AvailabilityPolicyInput {
  return {
    // 2026-12-24 10:00 KST (Thursday, dayOfWeek = 4)
    now: new Date('2026-12-24T01:00:00.000Z'),
    branchSlug: 'jongno',
    date: '2026-12-24',
    pax: 4,
    branch: {
      bookingMode: 'ONLINE',
      maxPax: 20,
      bookingCutoffHours: 6,
      maxAdvanceDays: 21,
      holidayUsesSundayHours: true,
    },
    operatingHours: baseHours(),
    holiday: null,
    slotDefaults: [
      { slotTime: '11:00:00', capacity: 1 }, // before openTime -> hidden
      { slotTime: '11:30:00', capacity: 1 }, // <6h cutoff -> CLOSED
      { slotTime: '15:00:00', capacity: 1 }, // break -> BREAK_TIME
      { slotTime: '16:00:00', capacity: 1 }, // break -> BREAK_TIME
      { slotTime: '17:00:00', capacity: 1 }, // >=6h -> AVAILABLE
      { slotTime: '18:00:00', capacity: 1 }, // booked -> FULL
      { slotTime: '19:00:00', capacity: 1 }, // override 0 -> CLOSED
      { slotTime: '20:00:00', capacity: 1 }, // override 2, booked 1 -> AVAILABLE (1)
      { slotTime: '21:30:00', capacity: 1 }, // after closeTime -> hidden
    ],
    slotOverrides: new Map([
      ['19:00:00', 0],
      ['20:00:00', 2],
    ]),
    activeReservationCounts: new Map([
      ['18:00:00', 1],
      ['20:00:00', 1],
    ]),
    ...overrides,
  };
}

describe('calcDepositUsd', () => {
  it('follows the tiered USD deposit formula', () => {
    expect(calcDepositUsd(1)).toBe(0);
    expect(calcDepositUsd(8)).toBe(0);
    expect(calcDepositUsd(9)).toBe(100);
    expect(calcDepositUsd(19)).toBe(100);
    expect(calcDepositUsd(20)).toBe(200);
    expect(calcDepositUsd(29)).toBe(200);
    expect(calcDepositUsd(30)).toBe(300);
    expect(calcDepositUsd(79)).toBe(700);
  });
});

describe('booking session token', () => {
  it('issues, verifies, and rejects expired or tampered tokens', () => {
    const t0 = new Date('2026-12-24T01:00:00.000Z');
    const { bookingSessionToken } = issueBookingSessionToken(SECRET, t0);

    expect(verifyBookingSessionToken(SECRET, bookingSessionToken, t0)).toBe(true);
    expect(
      verifyBookingSessionToken(SECRET, bookingSessionToken, new Date('2026-12-24T01:29:59.000Z')),
    ).toBe(true);
    expect(
      verifyBookingSessionToken(SECRET, bookingSessionToken, new Date('2026-12-24T01:30:00.000Z')),
    ).toBe(false);
    expect(verifyBookingSessionToken('wrong-secret-000000000000000000000', bookingSessionToken, t0)).toBe(
      false,
    );
    expect(verifyBookingSessionToken(SECRET, `${bookingSessionToken}x`, t0)).toBe(false);
    expect(verifyBookingSessionToken(SECRET, undefined, t0)).toBe(false);
    expect(verifyBookingSessionToken(SECRET, 'not-a-token', t0)).toBe(false);
    expect(verifyBookingSessionToken(SECRET, 'a.b.c', t0)).toBe(false);
    expect(verifyBookingSessionToken(SECRET, '.', t0)).toBe(false);
  });
});

describe('evaluateAvailability', () => {
  it('evaluates operating hours, break time, cutoff, overrides, and active counts', () => {
    const res = evaluateAvailability(baseInput());
    expect(res.depositRequired).toBe(false);
    expect(res.depositAmountUsd).toBe(0);
    expect(res.isPublicHoliday).toBe(false);
    expect(res.operatingHours.dayOfWeek).toBe(4);
    expect(res.slots).toEqual([
      { slotTime: '11:30', remainingTeams: 0, status: 'CLOSED' },
      { slotTime: '15:00', remainingTeams: 0, status: 'BREAK_TIME' },
      { slotTime: '16:00', remainingTeams: 0, status: 'BREAK_TIME' },
      { slotTime: '17:00', remainingTeams: 1, status: 'AVAILABLE' },
      { slotTime: '18:00', remainingTeams: 0, status: 'FULL' },
      { slotTime: '19:00', remainingTeams: 0, status: 'CLOSED' },
      { slotTime: '20:00', remainingTeams: 1, status: 'AVAILABLE' },
    ]);
  });

  it('uses Sunday operating hours on active public holidays when holidayUsesSundayHours is true', () => {
    const res = evaluateAvailability(
      baseInput({
        date: '2026-12-25', // Friday, Christmas
        holiday: { name: '기독탄신일' },
        pax: 10,
      }),
    );
    expect(res.isPublicHoliday).toBe(true);
    expect(res.holidayName).toBe('기독탄신일');
    expect(res.operatingHours.dayOfWeek).toBe(0);
    expect(res.operatingHours.breakStartTime).toBeNull();
    expect(res.depositRequired).toBe(true);
    expect(res.depositAmountUsd).toBe(100);
    expect(res.slots.find((s) => s.slotTime === '15:00')?.status).toBe('AVAILABLE');
  });

  it('ignores public holiday Sunday hours when holidayUsesSundayHours is false', () => {
    const res = evaluateAvailability(
      baseInput({
        date: '2026-12-25',
        holiday: { name: '기독탄신일' },
        branch: {
          bookingMode: 'ONLINE',
          maxPax: 20,
          bookingCutoffHours: 6,
          maxAdvanceDays: 21,
          holidayUsesSundayHours: false,
        },
      }),
    );
    expect(res.operatingHours.dayOfWeek).toBe(5);
    expect(res.slots.find((s) => s.slotTime === '15:00')?.status).toBe('BREAK_TIME');
  });

  it('returns empty slots when the day is closed', () => {
    const hours = baseHours();
    hours[4]!.isClosed = true;
    const res = evaluateAvailability(baseInput({ operatingHours: hours }));
    expect(res.operatingHours.isClosed).toBe(true);
    expect(res.slots).toEqual([]);
  });

  it('rejects WALK_IN_ONLY, pax over limit, and out-of-range dates with domain errors', () => {
    expect(() =>
      evaluateAvailability(
        baseInput({
          branch: {
            bookingMode: 'WALK_IN_ONLY',
            maxPax: 20,
            bookingCutoffHours: 6,
            maxAdvanceDays: 21,
            holidayUsesSundayHours: false,
          },
        }),
      ),
    ).toThrow(ConflictError);

    try {
      evaluateAvailability(baseInput({ pax: 21 }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe('MAX_PAX_EXCEEDED');
    }

    try {
      evaluateAvailability(baseInput({ date: '2026-12-23' }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe('DATE_OUT_OF_RANGE');
    }

    try {
      evaluateAvailability(baseInput({ date: '2027-01-15' })); // +22 days
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe('DATE_OUT_OF_RANGE');
    }

    try {
      evaluateAvailability(baseInput({ date: '2026-02-30' }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces exact cutoff boundary and default capacity 0 / override reopening', () => {
    // 2026-12-24 12:00:00 KST === 03:00:00Z; cutoff=6h -> 18:00 KST is exact boundary
    const atBoundary = evaluateAvailability(
      baseInput({
        now: new Date('2026-12-24T03:00:00.000Z'),
        slotDefaults: [
          { slotTime: '17:50:00', capacity: 1 },
          { slotTime: '18:00:00', capacity: 1 },
          { slotTime: '19:00:00', capacity: 0 }, // default closed
          { slotTime: '19:10:00', capacity: 0 }, // reopened via override
        ],
        slotOverrides: new Map([['19:10:00', 2]]),
        activeReservationCounts: new Map(),
      }),
    );
    expect(atBoundary.slots).toEqual([
      { slotTime: '17:50', remainingTeams: 0, status: 'CLOSED' },
      { slotTime: '18:00', remainingTeams: 1, status: 'AVAILABLE' },
      { slotTime: '19:00', remainingTeams: 0, status: 'CLOSED' },
      { slotTime: '19:10', remainingTeams: 2, status: 'AVAILABLE' },
    ]);

    // 1ms past cutoff -> 18:00 becomes CLOSED
    const pastBoundary = evaluateAvailability(
      baseInput({
        now: new Date('2026-12-24T03:00:00.001Z'),
        slotDefaults: [{ slotTime: '18:00:00', capacity: 1 }],
        slotOverrides: new Map(),
        activeReservationCounts: new Map(),
      }),
    );
    expect(pastBoundary.slots).toEqual([{ slotTime: '18:00', remainingTeams: 0, status: 'CLOSED' }]);
  });
});
