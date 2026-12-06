import { DEPOSIT_MIN_PAX } from '../../config/constants.js';

// Real-card test override (PAYMENT_TEST_EMAILS / PAYMENT_TEST_DEPOSIT_USD, payment-and-deposit-policy.md 2.1.1).
export interface PaymentTestDeposit {
  emails: ReadonlySet<string>; // normalized (trim + lowercase)
  usd: number;
}

// Deposit tiers (payment-and-deposit-policy.md 2.1):
// 1-8 -> $0, 9-19 -> $100, 20-79 -> $100 + ceil((pax - 19) / 10) * $100
// guestEmail must already be normalized (normalizeGuestEmail).
export function calcDepositUsd(pax: number, guestEmail?: string, test?: PaymentTestDeposit): number {
  if (pax < DEPOSIT_MIN_PAX) return 0;
  if (guestEmail && test?.emails.has(guestEmail)) return test.usd;
  if (pax <= 19) return 100;
  return 100 + Math.ceil((pax - 19) / 10) * 100;
}

// KST calendar day difference: reservedDateKst - todayKst
export function diffCalendarDays(reservedDateKst: string, todayKst: string): number {
  const a = new Date(`${reservedDateKst}T00:00:00Z`).getTime();
  const b = new Date(`${todayKst}T00:00:00Z`).getTime();
  return Math.round((a - b) / 86_400_000);
}

// 4-tier cancellation penalty policy (payment-and-deposit-policy.md 4.1)
export function calcCancelPenaltyRate(reservedDateKst: string, todayKst: string): 0 | 50 | 100 {
  const days = diffCalendarDays(reservedDateKst, todayKst);
  if (days >= 3) return 0;
  if (days === 2) return 50;
  return 100;
}

// Re-authorization replacement amount: never reduces existing deposit (policy 3.4)
export function calcReauthorizationAmountUsd(
  newPax: number,
  currentAuthorizedUsd: number,
  guestEmail?: string,
  test?: PaymentTestDeposit,
): number {
  return Math.max(calcDepositUsd(newPax, guestEmail, test), currentAuthorizedUsd);
}
