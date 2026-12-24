import { DEPOSIT_MIN_PAX } from '../../config/constants.js';
import { addDaysYmd, formatKstDate, kstDateTimeToUtc } from '../slots/policy.js';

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

// A Stripe card hold lasts days (Visa: 4 days 18 hours), PayPal's 29 days. A Stripe booking made earlier than this
// saves the card and the hold is placed from here: it then outlives the D+2 00:00 KST auto-void with hours to spare
// (payment-and-deposit-policy.md 3.6).
export function savedCardHoldAt(reservedDateKst: string): Date {
  return kstDateTimeToUtc(addDaysYmd(reservedDateKst, -3), '12:00:00');
}

// A refused saved-card hold can be paid again until free cancellation ends (D-3 23:59 KST); from D-2 00:00 KST the
// reservation is cancelled, since no penalty could be charged from then on (payment-and-deposit-policy.md 3.6).
export function depositRetryDeadline(reservedDateKst: string): Date {
  return kstDateTimeToUtc(addDaysYmd(reservedDateKst, -2), '00:00:00');
}

// A staff-requested deposit (DEPOSIT_PENDING: console create of 9+, or a party grown to 9+) is paid within 1 hour of
// the request or the reservation is auto-cancelled; no reminder (payment-and-deposit-policy.md 3.6, owner 2026.12.18).
export const DEPOSIT_REQUEST_TTL_MS = 3_600_000;
// Such a request is refused when the visit starts in less than this.
export const DEPOSIT_REQUEST_MIN_LEAD_MS = 2 * 3_600_000;
/** rawPayload.requestedBy of an INCREMENTAL row staff opened (party increase waiting for the guest's deposit). */
export const STAFF_PAX_REQUEST = 'STAFF';

/**
 * Party increase waiting for the guest's deposit (payment-and-deposit-policy.md 3.4.1): the open INCREMENTAL row whose
 * pending size is above the current one. staffOnly = only a request staff made (not the guest's own checkout).
 */
export function openPaxIncrease(
  payments: Array<{ paymentKind: string; status: string; pendingExpiresAt: Date | null; pendingChangesJson: unknown; rawPayload: unknown; authorizedAmount: string }>,
  reservation: { status: string; pax: number },
  // null: trust the row status (staff screens read the DB clock-free; the TTL job expires rows every minute).
  now: Date | null,
  staffOnly = false,
): { pax: number; depositAmountUsd: number; expiresAt: string } | null {
  if (reservation.status !== 'CONFIRMED') return null;
  for (const p of payments) {
    const pax = (p.pendingChangesJson as { pax?: unknown } | null)?.pax;
    if (p.paymentKind !== 'INCREMENTAL' || p.status !== 'CREATED' || !p.pendingExpiresAt || (now && p.pendingExpiresAt <= now)) continue;
    if (typeof pax !== 'number' || pax <= reservation.pax) continue;
    if (staffOnly && (p.rawPayload as { requestedBy?: unknown } | null)?.requestedBy !== STAFF_PAX_REQUEST) continue;
    return { pax, depositAmountUsd: Number(p.authorizedAmount), expiresAt: p.pendingExpiresAt.toISOString() };
  }
  return null;
}

export function depositRequestDeadline(requestedAt: Date): Date {
  return new Date(requestedAt.getTime() + DEPOSIT_REQUEST_TTL_MS);
}

// When an owed deposit must be paid: the stored deadline (DEPOSIT_PENDING), else free cancellation's end (AUTH_FAILED).
export function owedDepositDeadline(r: { depositStatus: string; depositDueAt: Date | null; reservedDate: string }): Date {
  return (r.depositStatus === 'DEPOSIT_PENDING' && r.depositDueAt) || depositRetryDeadline(r.reservedDate);
}

// A deadline at 00:00 KST is shown as 11:59 PM the day before, like the deposit mails always did.
export function deadlineForDisplay(deadline: Date): Date {
  return formatKstDate(deadline) !== formatKstDate(new Date(deadline.getTime() - 1)) ? new Date(deadline.getTime() - 60_000) : deadline;
}

export function savesCardFirst(provider: 'paypal' | 'stripe', reservedDateKst: string, now: Date): boolean {
  return provider === 'stripe' && now.getTime() < savedCardHoldAt(reservedDateKst).getTime();
}
