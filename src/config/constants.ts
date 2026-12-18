export const MAX_PUBLIC_PAX = 79;
export const DEPOSIT_MIN_PAX = 9;
export const BOOKING_SESSION_TTL_MS = 30 * 60 * 1000;
// Deposit checkout window: PENDING_PAYMENT slot hold and INCREMENTAL re-authorization orders (payment-and-deposit-policy.md 3.2).
export const PAYMENT_TTL_MINUTES = 10;
export const PAYMENT_TTL_MS = PAYMENT_TTL_MINUTES * 60_000;
// Visit time + 10 min: the NO_SHOW window opens and a CONFIRMED reservation shows as 방문완료 (VISITED, display only).
export const VISIT_DONE_AFTER_MS = 10 * 60_000;
// The one "visit passed" rule: 방문완료 display, NO_SHOW window start, guest lookup/resend cut-off.
export const isVisitDone = (reservedAt: Date, now: Date): boolean =>
  now.getTime() >= reservedAt.getTime() + VISIT_DONE_AFTER_MS;
// purge-abandoned-holds: EXPIRED never-paid holds are hard-deleted this long after expiry (security-rbac-and-privacy-policy.md 4.2.1).
export const ABANDONED_HOLD_RETENTION_DAYS = 30;

// reservation-api.md 2.2: 1~8 -> $0, 9~19 -> $100, 20~79 -> $100 + ceil((pax - 19) / 10) * $100
export function calcDepositUsd(pax: number): number {
  if (pax < DEPOSIT_MIN_PAX) return 0;
  if (pax <= 19) return 100;
  return 100 + Math.ceil((pax - 19) / 10) * 100;
}

// Day-before visit reminder (VISIT_REMINDER) goes out from this KST time on the day before the visit.
export const VISIT_REMINDER_KST_TIME = '10:00';

// First line of private_notes on every reservation imported from the old site (migrate-legacy-lib.ts); tells an
// imported DEPOSIT_PENDING from a staff-requested one (payment-and-deposit-policy.md 3.6).
export const LEGACY_PRIVATE_NOTE_MARKER = '[이관] 레거시 예약';
