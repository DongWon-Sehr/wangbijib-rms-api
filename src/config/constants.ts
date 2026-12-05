export const MAX_PUBLIC_PAX = 79;
export const DEPOSIT_MIN_PAX = 9;
export const BOOKING_SESSION_TTL_MS = 30 * 60 * 1000;
// Deposit checkout window: PENDING_PAYMENT slot hold and INCREMENTAL re-authorization orders (payment-and-deposit-policy.md 3.2).
export const PAYMENT_TTL_MINUTES = 10;
export const PAYMENT_TTL_MS = PAYMENT_TTL_MINUTES * 60_000;

// reservation-api.md 2.2: 1~8 -> $0, 9~19 -> $100, 20~79 -> $100 + ceil((pax - 19) / 10) * $100
export function calcDepositUsd(pax: number): number {
  if (pax < DEPOSIT_MIN_PAX) return 0;
  if (pax <= 19) return 100;
  return 100 + Math.ceil((pax - 19) / 10) * 100;
}
