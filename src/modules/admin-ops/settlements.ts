import { and, asc, between, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  isStaffVisibleStatus,
  legacyReservationPayments,
  reservationPayments,
  reservations,
  type FeeBearer,
} from '../../infra/db/schema/index.js';
import { NotFoundError, ValidationError } from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { resolveAllowedBranchFilter } from '../admin-reservations/query-service.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { formatKstDate, isValidYmd, kstDateTimeToUtc } from '../slots/policy.js';
import { assertDateRange } from './service.js';

// Branch settlement (reservation-api.md 8.5.1, payment-and-deposit-policy.md 7.1.3).

type Charge = typeof legacyReservationPayments.$inferSelect;
export type ChargeMapping = 'LINKED' | 'MANUAL' | 'UNMAPPED' | 'EXCLUDED';

export type ChargeMappingInput = {
  manualRefund?: { amount: number; refundedAt: string } | null | undefined;
  feeBearer?: FeeBearer | undefined;
  branchPaid?: boolean | undefined;
  refundPending?: boolean | undefined;
  fee?: number | null | undefined;
  note?: string | null | undefined;
} & (
  | { mapping: 'LINKED'; reservationId: string }
  | {
      mapping: 'MANUAL';
      branchId: string;
      customerName?: string | null | undefined;
      visitDate?: string | null | undefined;
      pax?: number | null | undefined;
    }
  | { mapping: 'EXCLUDED'; note: string }
  | { mapping: 'UNMAPPED' }
);

// Money is summed in integer hundredths, whatever the currency (NUMERIC(_,2) columns).
export const toCents = (v: string | null) => Math.round(Number(v ?? 0) * 100);

type ChargeMoney = {
  source: string;
  captured: number;
  refunded: number;
  fee: number | null;
  feeReturned: number;
  feeBearer: FeeBearer;
  branchPaid: boolean;
  refundPending: boolean;
};

// Squarespace gives back its own 3% on a refund, Stripe keeps the rest (payment-and-deposit-policy.md 7.1.1).
const SQUARESPACE_FEE_RATE = 0.03;

/**
 * The fee that remains in the end and who owes whom, in hundredths. A pending refund counts as already made.
 * The two amounts are null while the branch bears a fee nobody knows yet.
 */
export function settle(m: ChargeMoney): { finalFee: number | null; payToBranch: number | null; dueFromBranch: number | null } {
  const toRefund = m.refundPending ? Math.max(m.captured - m.refunded, 0) : 0;
  // shortcut: every legacy Stripe charge counts as a Squarespace one, store the kind if another one ever waits for a refund.
  const willReturn = m.source === 'stripe' ? Math.round(toRefund * SQUARESPACE_FEE_RATE) : 0;
  const paidFee = m.fee == null ? null : m.fee - m.feeReturned;
  const finalFee = paidFee == null || !toRefund ? paidFee : Math.max(paidFee - willReturn, 0);
  const branchFee = m.feeBearer === 'HQ' ? 0 : finalFee;
  if (branchFee == null) return { finalFee, payToBranch: null, dueFromBranch: null };
  // Already holding the full charge, the branch owes back whatever the guest got refunded.
  const balance = (m.branchPaid ? 0 : m.captured) - m.refunded - toRefund - branchFee;
  return { finalFee, payToBranch: Math.max(balance, 0), dueFromBranch: Math.max(-balance, 0) };
}

export function chargeMapping(c: Pick<Charge, 'excluded' | 'reservationId' | 'branchId'>): ChargeMapping {
  if (c.excluded) return 'EXCLUDED';
  if (c.reservationId) return 'LINKED';
  return c.branchId ? 'MANUAL' : 'UNMAPPED';
}

const fromCents = (v: number | null) => (v == null ? null : v / 100);

function money(m: ChargeMoney) {
  const { finalFee, payToBranch, dueFromBranch } = settle(m);
  return {
    captured: m.captured / 100,
    refunded: m.refunded / 100,
    fee: fromCents(m.fee),
    feeReturned: m.feeReturned / 100,
    feeBearer: m.feeBearer,
    branchPaid: m.branchPaid,
    refundPending: m.refundPending && m.refunded < m.captured,
    finalFee: fromCents(finalFee),
    payToBranch: fromCents(payToBranch),
    dueFromBranch: fromCents(dueFromBranch),
  };
}

// paymentId only serves the statements.
const toResponse = ({ paymentId: _, ...row }: Row) => row;

function legacyRow(c: Charge, r: { reservationCode: string; reservedDate: string } | null, isAdmin: boolean) {
  const refundTimes = [c.refundedAt, c.manualRefundedAt].filter((d) => d != null).map((d) => d.getTime());
  return {
    kind: 'LEGACY' as const,
    source: isAdmin ? c.source : null,
    branchId: c.branchId,
    reservationId: c.reservationId,
    reservationCode: r?.reservationCode ?? null,
    reservedDate: r?.reservedDate ?? c.visitDate,
    // Branches are settled by visit month; the payment date stands in only while no visit date is known.
    settlementDate: r?.reservedDate ?? c.visitDate ?? formatKstDate(c.chargedAt),
    chargedAt: c.chargedAt.toISOString(),
    refundedAt: refundTimes.length ? new Date(Math.max(...refundTimes)).toISOString() : null,
    captureReason: null,
    currency: c.currency,
    ...money({
      source: c.source,
      captured: toCents(c.gross),
      refunded: toCents(c.refundedAmount) + toCents(c.manualRefundAmount),
      fee: c.fee == null ? null : toCents(c.fee),
      feeReturned: toCents(c.feeReturned),
      feeBearer: c.feeBearer,
      branchPaid: c.branchPaid,
      refundPending: c.refundPending,
    }),
    ...(c.excluded ? { finalFee: 0, payToBranch: 0, dueFromBranch: 0 } : {}),
    chargeId: c.id,
    paymentId: null,
    mapping: chargeMapping(c),
    customerName: isAdmin ? c.customerName : null,
    customerEmail: isAdmin ? c.customerEmail : null,
    // What the ADMIN edit form starts from.
    pax: isAdmin ? c.pax : null,
    note: isAdmin ? c.note : null,
    manualRefund:
      isAdmin && c.manualRefundAmount != null && c.manualRefundedAt
        ? { amount: Number(c.manualRefundAmount), refundedAt: formatKstDate(c.manualRefundedAt) }
        : null,
  };
}

export type Row = Omit<ReturnType<typeof legacyRow>, 'kind' | 'captureReason' | 'chargeId' | 'paymentId' | 'mapping'> & {
  kind: 'LEGACY' | 'NEW';
  captureReason: string | null;
  chargeId: string | null;
  paymentId: string | null;
  mapping: ChargeMapping | null;
};

/** One entry per currency. What HQ pays and what the branch owes are added up apart, never offset. */
function settlementTotals(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.currency, [...(groups.get(r.currency) ?? []), r]);
  const cents = (v: number) => Math.round(v * 100);
  const sum = (list: Row[], pick: (r: Row) => number | null) => list.reduce((total, r) => total + cents(pick(r) ?? 0), 0) / 100;
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, list]) => ({
      currency,
      count: list.length,
      captured: sum(list, (r) => r.captured),
      refunded: sum(list, (r) => r.refunded),
      fee: sum(list, (r) => (r.feeBearer === 'HQ' ? 0 : r.finalFee)),
      hqFee: sum(list, (r) => (r.feeBearer === 'HQ' ? r.finalFee : 0)),
      payToBranch: sum(list, (r) => r.payToBranch),
      dueFromBranch: sum(list, (r) => r.dueFromBranch),
      feeUnknownCount: list.filter((r) => r.payToBranch == null).length,
    }));
}

// Same rule as settlementDate in legacyRow. Needs the left join on the charge's reservation.
export const legacySettlementDate = sql<string>`COALESCE(${reservations.reservedDate}, ${legacyReservationPayments.visitDate}, (${legacyReservationPayments.chargedAt} AT TIME ZONE 'Asia/Seoul')::date)`;

/** Legacy and new charges with their live amounts, newest settlement date first. */
export async function loadSettlementRows(db: Pick<Db, 'select'>, isAdmin: boolean, filter: { legacy?: SQL | undefined; fresh?: SQL | undefined } = {}): Promise<Row[]> {
  const c = legacyReservationPayments;
  const p = reservationPayments;
  const legacy = await db
    .select({ charge: c, reservation: { reservationCode: reservations.reservationCode, reservedDate: reservations.reservedDate } })
    .from(c)
    .leftJoin(reservations, eq(reservations.id, c.reservationId))
    .where(filter.legacy);
  const fresh = await db
    .select({ payment: p, reservation: reservations })
    .from(p)
    .innerJoin(reservations, eq(reservations.id, p.reservationId))
    .where(and(ne(p.provider, 'legacy_squarespace'), ne(p.status, 'CAPTURE_DECLINED'), isNotNull(p.capturedAmount), isNotNull(p.capturedAt), filter.fresh));

  return [
    ...legacy.map((l) => legacyRow(l.charge, l.reservation, isAdmin)),
    ...fresh.map(({ payment, reservation: r }) => ({
      kind: 'NEW' as const,
      source: isAdmin ? (payment.provider as 'stripe' | 'paypal') : null,
      branchId: r.branchId,
      reservationId: r.id,
      reservationCode: r.reservationCode,
      reservedDate: r.reservedDate,
      settlementDate: r.reservedDate,
      chargedAt: payment.capturedAt!.toISOString(),
      refundedAt: payment.refundedAt?.toISOString() ?? null,
      captureReason: payment.captureReason,
      currency: payment.currency,
      ...money({
        source: payment.provider,
        captured: toCents(payment.capturedAmount),
        refunded: toCents(payment.refundedAmount),
        fee: payment.providerFee == null ? null : toCents(payment.providerFee),
        feeReturned: toCents(payment.refundedFee),
        feeBearer: 'BRANCH',
        branchPaid: false,
        refundPending: false,
      }),
      chargeId: null,
      paymentId: payment.id,
      mapping: null,
      customerName: null,
      customerEmail: null,
      pax: null,
      note: null,
      manualRefund: null,
    })),
  ].sort((a, b) => b.settlementDate.localeCompare(a.settlementDate) || b.chargedAt.localeCompare(a.chargedAt));
}

export async function getSettlements(
  db: Pick<Db, 'select'>,
  principal: AdminPrincipal,
  query: { from: string; to: string; branchIds?: string | undefined; branchId?: string | undefined },
) {
  assertDateRange(query.from, query.to, 3660); // 월 지정 may span years
  const allowed = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
  const isAdmin = principal.role === 'ADMIN';
  // Charges without a branch belong to nobody's filter: ADMIN sees them only when not filtering.
  const withUnassigned = isAdmin && !query.branchIds && !query.branchId;
  const c = legacyReservationPayments;

  const [branchRows, rows] = await Promise.all([
    db
      .select({ id: branches.id, nameI18n: branches.nameI18n })
      .from(branches)
      .where(inArray(branches.id, allowed))
      .orderBy(asc(branches.displayOrder), asc(branches.slug)),
    loadSettlementRows(db, isAdmin, {
      legacy: and(
        between(legacySettlementDate, query.from, query.to),
        withUnassigned ? or(inArray(c.branchId, allowed), isNull(c.branchId)) : inArray(c.branchId, allowed),
        isAdmin ? undefined : eq(c.excluded, false),
      ),
      fresh: and(between(reservations.reservedDate, query.from, query.to), inArray(reservations.branchId, allowed)),
    }),
  ]);

  const counted = rows.filter((r) => r.mapping !== 'EXCLUDED');
  const totalsOf = (branchId: string | null) => settlementTotals(counted.filter((r) => r.branchId === branchId));
  const unassigned = totalsOf(null);
  return {
    period: { from: query.from, to: query.to },
    branches: [
      ...branchRows.map((b) => ({ branchId: b.id as string | null, branchNameKo: b.nameI18n.ko ?? b.nameI18n.en, totals: totalsOf(b.id) })),
      ...(unassigned.length ? [{ branchId: null, branchNameKo: '지점 미지정', totals: unassigned }] : []),
    ],
    rows: rows.map(toResponse),
  };
}

function assertYmd(value: string | null | undefined, field: string): void {
  if (value != null && !isValidYmd(value)) throw new ValidationError('Invalid date.', { field });
}

export async function mapSettlementCharge(db: Db, principal: AdminPrincipal, chargeId: string, input: ChargeMappingInput, clock: ClockPort) {
  if (input.mapping === 'MANUAL') assertYmd(input.visitDate, 'visitDate');
  assertYmd(input.manualRefund?.refundedAt, 'manualRefund.refundedAt');

  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.id, chargeId)).limit(1).for('update');
    if (!before) throw new NotFoundError('Settlement charge not found.');

    // Every state starts from an empty mapping, so nothing of the previous one is left behind.
    const next: Partial<typeof legacyReservationPayments.$inferInsert> = {
      reservationId: null,
      branchId: null,
      excluded: false,
      visitDate: null,
      pax: null,
      // Unlinking is a decision too: 'manual' keeps the importer from linking it again. A never-mapped charge stays open.
      matchMethod: input.mapping === 'UNMAPPED' && chargeMapping(before) === 'UNMAPPED' ? before.matchMethod : 'manual',
      updatedAt: clock.now(),
    };
    let reservation: { reservationCode: string; reservedDate: string } | null = null;
    if (input.mapping === 'LINKED') {
      const [r] = await tx.select().from(reservations).where(eq(reservations.id, input.reservationId)).limit(1).for('share');
      if (!r || !isStaffVisibleStatus(r.status)) throw new NotFoundError('Reservation not found.');
      next.reservationId = r.id;
      next.branchId = r.branchId;
      reservation = r;
    } else if (input.mapping === 'MANUAL') {
      const [b] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId)).limit(1);
      if (!b) throw new NotFoundError('Branch not found.');
      next.branchId = b.id;
      next.visitDate = input.visitDate === undefined ? before.visitDate : input.visitDate;
      next.pax = input.pax === undefined ? before.pax : input.pax;
      if (input.customerName !== undefined) next.customerName = input.customerName || null;
    } else if (input.mapping === 'EXCLUDED') {
      next.excluded = true;
    }
    if ('note' in input && input.note !== undefined) next.note = input.note || null;
    if (input.feeBearer) next.feeBearer = input.feeBearer;
    if (input.branchPaid !== undefined) next.branchPaid = input.branchPaid;
    if (input.fee !== undefined) {
      if (before.source !== 'eximbay') throw new ValidationError('The fee can only be edited for Eximbay charges.', { field: 'fee' });
      next.fee = input.fee == null ? null : input.fee.toFixed(2);
      // Below the returned part the branch would earn money on a fee.
      if (input.fee != null && (toCents(next.fee) > toCents(before.gross) || toCents(next.fee) < toCents(before.feeReturned))) {
        throw new ValidationError('The fee must be between the returned fee and the charged amount.', { field: 'fee' });
      }
    }
    if (input.manualRefund !== undefined) {
      next.manualRefundAmount = input.manualRefund ? input.manualRefund.amount.toFixed(2) : null;
      next.manualRefundedAt = input.manualRefund ? kstDateTimeToUtc(input.manualRefund.refundedAt, '00:00') : null;
      if (input.manualRefund && toCents(before.refundedAmount) + toCents(next.manualRefundAmount!) > toCents(before.gross)) {
        throw new ValidationError('Refunds cannot exceed the charged amount.', { field: 'manualRefund.amount' });
      }
    }

    if (input.refundPending !== undefined) next.refundPending = input.refundPending;
    const manualRefund = next.manualRefundAmount === undefined ? before.manualRefundAmount : next.manualRefundAmount;
    const leftToRefund = toCents(before.gross) - toCents(before.refundedAmount) - toCents(manualRefund);
    if (input.refundPending && leftToRefund <= 0) {
      throw new ValidationError('Nothing is left to refund.', { field: 'refundPending' });
    }
    if ((input.refundPending || input.branchPaid) && (next.refundPending ?? before.refundPending) && (next.branchPaid ?? before.branchPaid) && leftToRefund > 0) {
      throw new ValidationError('A charge already paid to the branch cannot wait for a refund.', { field: 'refundPending' });
    }

    const [after] = await tx.update(legacyReservationPayments).set(next).where(eq(legacyReservationPayments.id, chargeId)).returning();
    // No customer name, email or free-text note here (security-rbac-and-privacy-policy.md 2.1).
    const audit = (c: Charge) => ({
      mapping: chargeMapping(c),
      branchId: c.branchId,
      reservationId: c.reservationId,
      feeBearer: c.feeBearer,
      manualRefundAmount: c.manualRefundAmount,
      branchPaid: c.branchPaid,
      refundPending: c.refundPending,
      fee: c.fee,
    });
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'SETTLEMENT_CHARGE_MAPPED',
      targetType: 'SETTLEMENT_CHARGE',
      targetId: chargeId,
      targetSummary: `${after!.externalId} / ${after!.gross} ${after!.currency}`,
      changes: { before: audit(before), after: audit(after!) },
    });
    return toResponse(legacyRow(after!, reservation, true));
  });
}
