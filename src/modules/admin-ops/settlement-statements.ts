import { and, asc, between, desc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  adminUsers,
  branches,
  legacyReservationPayments,
  reservations,
  settlementStatementItems,
  settlementStatements,
} from '../../infra/db/schema/index.js';
import { ConflictError, NotFoundError, ValidationError } from '../../infra/http/errors.js';
import { acquireAdvisoryLocks, SETTLEMENT_LOCK_KEY } from '../../infra/lock/advisory-lock.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { resolveAllowedBranchFilter } from '../admin-reservations/query-service.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { addDaysYmd, formatKstDate, isValidYmd } from '../slots/policy.js';
import { getSettlements, legacySettlementDate, loadSettlementRows, toCents, type Row } from './settlements.js';

// Monthly confirmation, statements and payment (payment-and-deposit-policy.md 7.2, reservation-api.md 8.5.2).

type Reader = Pick<Db, 'select'>;
type Statement = typeof settlementStatements.$inferSelect;
type Item = typeof settlementStatementItems.$inferSelect;
type ItemFields = Omit<Item, 'id' | 'statementId' | 'kind' | 'originMonth' | 'payToBranch' | 'dueFromBranch' | 'rate' | 'payToBranchKrw' | 'dueFromBranchKrw'>;
type Rates = Record<string, number>;

export interface ConfirmInput {
  dryRun: boolean;
  branchIds?: string[] | undefined;
  months?: Array<{ month: string; rateDate?: string | null | undefined; rates?: Rates | undefined }> | undefined;
  expected?: Array<{ month: string; branchId: string; payToBranchKrw: number; dueFromBranchKrw: number }> | undefined;
}

interface Blocker {
  reason: 'FEE_UNKNOWN' | 'REFUND_PENDING';
  reservationCode: string | null;
  chargeId: string | null;
}
/** One line of a statement still to be written. `cents` is signed: positive is paid to the branch. */
interface Line {
  key: string;
  kind: Item['kind'];
  originMonth: string;
  cents: number;
  rate: number | null;
  /** The rate is the confirming month's, not one an earlier statement already fixed. */
  needsRate: boolean;
  fields: ItemFields;
}

const monthOf = (ymd: string) => ymd.slice(0, 7);
const decimal = (cents: number) => (cents / 100).toFixed(2);
const signedCents = (i: { payToBranch: string; dueFromBranch: string }) => toCents(i.payToBranch) - toCents(i.dueFromBranch);

/** Hundredths × rate (4 decimals) in whole won, half up, without floating point. `cents` is not negative. */
export function toKrw(cents: number, rate: number): number {
  const scale = 1_000_000n; // 100 (hundredths) × 10,000 (rate decimals)
  return Number((BigInt(cents) * BigInt(Math.round(rate * 10_000)) + scale / 2n) / scale);
}

function blockerOf(row: Row): Blocker | null {
  const reason = row.payToBranch == null ? 'FEE_UNKNOWN' : row.refundPending ? 'REFUND_PENDING' : null;
  return reason && { reason, reservationCode: row.reservationCode, chargeId: row.chargeId };
}

const rowKey = (r: { chargeId: string | null; paymentId: string | null }) => r.chargeId ?? r.paymentId!;

function fieldsOf(r: Row): ItemFields {
  return {
    legacyPaymentId: r.chargeId,
    paymentId: r.paymentId,
    reservationCode: r.reservationCode,
    visitDate: r.reservedDate,
    chargedAt: new Date(r.chargedAt),
    refundedAt: r.refundedAt ? new Date(r.refundedAt) : null,
    currency: r.currency,
    captured: r.captured.toFixed(2),
    refunded: r.refunded.toFixed(2),
    fee: r.finalFee?.toFixed(2) ?? null,
    feeBearer: r.feeBearer,
    branchPaid: r.branchPaid,
  };
}

/** Live charges next to what non-cancelled statements already settled, per branch. */
class Ledger {
  private readonly rows: Map<string, Row>;
  private readonly settled = new Map<string, Map<string, Line[]>>();
  private readonly statementRates = new Map<string, Rates>();

  constructor(
    readonly live: Row[],
    statements: Statement[],
    items: Item[],
  ) {
    this.rows = new Map(live.map((r) => [rowKey(r), r]));
    const byId = new Map(statements.map((s) => [s.id, s]));
    for (const s of statements) this.statementRates.set(`${s.branchId}:${s.month}`, s.rates);
    for (const i of items) {
      const key = i.legacyPaymentId ?? i.paymentId;
      // The payment was deleted with its reservation: the settled numbers stay, nothing is left to compare.
      if (!key) continue;
      const { id: _, statementId, kind, originMonth, payToBranch, dueFromBranch, rate, payToBranchKrw: _p, dueFromBranchKrw: _d, ...fields } = i;
      this.add(byId.get(statementId)!.branchId, [{ key, kind, originMonth, cents: signedCents({ payToBranch, dueFromBranch }), rate: Number(rate), needsRate: false, fields }]);
    }
  }

  static async load(db: Reader): Promise<Ledger> {
    // shortcut: reads every captured charge, limit it to months still open once there are tens of thousands.
    const live = await loadSettlementRows(db, true);
    const statements = await db.select().from(settlementStatements).where(ne(settlementStatements.status, 'CANCELLED')).orderBy(asc(settlementStatements.month));
    const items = await db
      .select({ item: settlementStatementItems })
      .from(settlementStatementItems)
      .innerJoin(settlementStatements, eq(settlementStatements.id, settlementStatementItems.statementId))
      .where(ne(settlementStatements.status, 'CANCELLED'))
      .orderBy(asc(settlementStatements.month));
    return new Ledger(live, statements, items.map((i) => i.item));
  }

  isConfirmed(branchId: string, month: string): boolean {
    return this.statementRates.has(`${branchId}:${month}`);
  }

  confirm(branchId: string, month: string, rates: Rates, lines: Line[]): void {
    this.statementRates.set(`${branchId}:${month}`, rates);
    this.add(branchId, lines);
  }

  private add(branchId: string, lines: Line[]): void {
    const branch = this.settled.get(branchId) ?? new Map<string, Line[]>();
    this.settled.set(branchId, branch);
    for (const l of lines) branch.set(l.key, [...(branch.get(l.key) ?? []), l]);
  }

  /** The month's own charges. One settled before (its visit date moved here since) only ever gets adjustments. */
  charges(branchId: string, month: string, rates: Rates): { lines: Line[]; blockers: Blocker[] } {
    const lines: Line[] = [];
    const blockers: Blocker[] = [];
    for (const r of this.live) {
      if (r.branchId !== branchId || r.mapping === 'EXCLUDED' || monthOf(r.settlementDate) !== month || this.settled.get(branchId)?.has(rowKey(r))) continue;
      const blocker = blockerOf(r);
      if (blocker) blockers.push(blocker);
      const cents = toCents(String(r.payToBranch ?? 0)) - toCents(String(r.dueFromBranch ?? 0));
      lines.push({ key: rowKey(r), kind: 'CHARGE', originMonth: month, cents, rate: rates[r.currency] ?? null, needsRate: true, fields: fieldsOf(r) });
    }
    return { lines, blockers };
  }

  /** Live amount of a charge for this branch minus everything settled with it; meaningless while a blocker is there. */
  private difference(branchId: string, key: string) {
    const past = this.settled.get(branchId)?.get(key) ?? [];
    const row = this.rows.get(key);
    // Moved to another branch, unlinked or excluded: this branch gets everything back.
    const current = row && row.branchId === branchId && row.mapping !== 'EXCLUDED' ? row : null;
    const live = current ? toCents(String(current.payToBranch ?? 0)) - toCents(String(current.dueFromBranch ?? 0)) : 0;
    return { past, row, blocker: current && blockerOf(current), cents: live - past.reduce((sum, l) => sum + l.cents, 0) };
  }

  /** Something is still to be settled for the charge, with its own branch or one it was settled with before. */
  isPending(key: string): boolean {
    const own = this.rows.get(key)?.branchId;
    const settledWith = [...this.settled].filter(([, lines]) => lines.has(key)).map(([branchId]) => branchId);
    return [...(own ? [own] : []), ...settledWith].some((branchId) => {
      const { blocker, cents } = this.difference(branchId, key);
      return blocker != null || cents !== 0;
    });
  }

  /** What changed in confirmed months before `before`: live amount minus everything settled with this branch. */
  adjustments(branchId: string, before: string, rates: Rates): { lines: Line[]; blockers: Array<Blocker & { originMonth: string }> } {
    const lines: Line[] = [];
    const blockers: Array<Blocker & { originMonth: string }> = [];
    const settled = this.settled.get(branchId) ?? new Map<string, Line[]>();
    const late = this.live.filter((r) => r.branchId === branchId && !settled.has(rowKey(r)) && this.isConfirmed(branchId, monthOf(r.settlementDate)));
    for (const key of [...settled.keys(), ...late.map(rowKey)]) {
      const { past, row, blocker, cents } = this.difference(branchId, key);
      const originMonth = past[0]?.originMonth ?? monthOf(row!.settlementDate);
      if (originMonth >= before) continue;
      if (blocker) {
        blockers.push({ ...blocker, originMonth });
        continue;
      }
      if (!cents) continue;
      const fields = row ? fieldsOf(row) : past.at(-1)!.fields;
      // The rate it was settled at, so that a reversal cancels out in won too.
      const fixed = past.at(-1)?.rate ?? this.statementRates.get(`${branchId}:${originMonth}`)?.[fields.currency];
      lines.push({ key, kind: 'ADJUSTMENT', originMonth, cents, rate: fixed ?? rates[fields.currency] ?? null, needsRate: fixed == null, fields });
    }
    return { lines, blockers };
  }

  /** What confirming the month would settle for the branch; null when there is nothing to confirm. */
  plan(branchId: string, month: string, rates: Rates, lastEnded: string) {
    const own = this.charges(branchId, month, rates);
    const earlier = this.adjustments(branchId, month, rates);
    // Adjustments ride on the next month with its own amounts; alone they only fill the last ended month, not an old empty one.
    const hasOwn = own.blockers.length > 0 || own.lines.some((l) => l.cents !== 0);
    if (!hasOwn && !(month === lastEnded && (earlier.lines.length || earlier.blockers.length))) return null;
    return { own, earlier };
  }
}

const lastEndedMonth = (clock: ClockPort) => monthOf(addDaysYmd(`${monthOf(formatKstDate(clock.now()))}-01`, -1));
// Several reads that must agree while another admin confirms.
const SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** Per currency; what HQ pays and what the branch owes are never offset. */
function sumAmounts(lines: Array<{ currency: string; cents: number }>) {
  const byCurrency = new Map<string, { pay: number; due: number }>();
  for (const { currency, cents } of lines) {
    const t = byCurrency.get(currency) ?? { pay: 0, due: 0 };
    byCurrency.set(currency, { pay: t.pay + Math.max(cents, 0), due: t.due + Math.max(-cents, 0) });
  }
  return [...byCurrency.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, t]) => ({ currency, payToBranch: t.pay / 100, dueFromBranch: t.due / 100 }));
}

const lineKrw = (l: Line) => ({ pay: toKrw(Math.max(l.cents, 0), l.rate!), due: toKrw(Math.max(-l.cents, 0), l.rate!) });

const branchName = (b: { nameI18n: { ko?: string; en: string } }) => b.nameI18n.ko ?? b.nameI18n.en;

export async function confirmSettlements(db: Db, principal: AdminPrincipal, input: ConfirmInput, clock: ClockPort) {
  const allowed = resolveAllowedBranchFilter(principal, input.branchIds?.join(','));
  const lastEnded = lastEndedMonth(clock);
  const requested = input.months && [...input.months].sort((a, b) => (a.month < b.month ? -1 : 1));
  if (!requested && !input.dryRun) throw new ValidationError('months is required.', { field: 'months' });
  if (requested && new Set(requested.map((m) => m.month)).size !== requested.length) throw new ValidationError('Duplicate month.', { field: 'months' });
  for (const m of requested ?? []) {
    if (m.month > lastEnded) throw new ValidationError('The month has not ended yet.', { reason: 'MONTH_NOT_ENDED', month: m.month });
    if (m.rateDate ? !isValidYmd(m.rateDate) : !input.dryRun) throw new ValidationError('A valid rateDate is required.', { field: 'rateDate', month: m.month });
  }

  return db.transaction(async (tx) => {
    if (!input.dryRun) await acquireAdvisoryLocks(tx, [SETTLEMENT_LOCK_KEY]);
    const branchRows = await tx.select().from(branches).where(inArray(branches.id, allowed)).orderBy(asc(branches.displayOrder), asc(branches.slug));
    const ledger = await Ledger.load(tx);
    // Another branch may have confirmed the month already: its rates are the suggestion for a preview.
    const suggested = new Map<string, { rates: Rates; rateDate: string }>();
    if (input.dryRun) {
      const rows = await tx.select().from(settlementStatements).where(ne(settlementStatements.status, 'CANCELLED')).orderBy(asc(settlementStatements.confirmedAt));
      for (const s of rows) suggested.set(s.month, { rates: s.rates, rateDate: s.rateDate });
    }

    let months: NonNullable<ConfirmInput['months']> = requested ?? [];
    if (!requested) {
      const ended = ledger.live.map((r) => monthOf(r.settlementDate)).filter((month) => month < lastEnded);
      months = [...new Set(ended), lastEnded].sort().map((month) => ({ month }));
    }

    const plans: Array<{ branch: (typeof branchRows)[number]; month: string; rates: Rates; rateDate: string | null; lines: Line[]; blockers: Blocker[] }> = [];
    const alreadyConfirmed: Array<{ branchId: string; month: string }> = [];
    const monthInfo = [];
    for (const m of months) {
      const rates: Rates = { ...suggested.get(m.month)?.rates, ...m.rates, KRW: 1 };
      const rateDate = m.rateDate ?? suggested.get(m.month)?.rateDate ?? null;
      const currencies = new Set<string>();
      let planned = false;
      for (const branch of branchRows) {
        if (ledger.isConfirmed(branch.id, m.month)) {
          alreadyConfirmed.push({ branchId: branch.id, month: m.month });
          continue;
        }
        const plan = ledger.plan(branch.id, m.month, rates, lastEnded);
        if (!plan) continue;
        const { own, earlier } = plan;
        const lines = [...own.lines, ...earlier.lines];
        const blockers = [...own.blockers, ...earlier.blockers.map(({ originMonth: _, ...b }) => b)];
        plans.push({ branch, month: m.month, rates, rateDate, lines, blockers });
        planned = true;
        for (const l of lines) if (l.needsRate) currencies.add(l.fields.currency);
        if (!blockers.length) ledger.confirm(branch.id, m.month, rates, lines);
      }
      if (!planned && !requested) continue;
      currencies.delete('KRW');
      const { KRW: _, ...shownRates } = rates;
      monthInfo.push({
        month: m.month,
        currencies: [...currencies].sort(),
        rateDate,
        rates: shownRates,
        unmappedCount: ledger.live.filter((r) => r.mapping === 'UNMAPPED' && monthOf(r.settlementDate) === m.month).length,
      });
    }

    const items = plans.map((p) => {
      const krw = p.lines.every((l) => l.rate != null) ? p.lines.map(lineKrw) : null;
      return {
        month: p.month,
        branchId: p.branch.id,
        branchNameKo: branchName(p.branch),
        status: p.blockers.length ? ('BLOCKED' as const) : input.dryRun ? ('READY' as const) : ('CONFIRMED' as const),
        amounts: sumAmounts(p.lines.map((l) => ({ currency: l.fields.currency, cents: l.cents }))),
        payToBranchKrw: krw && krw.reduce((sum, k) => sum + k.pay, 0),
        dueFromBranchKrw: krw && krw.reduce((sum, k) => sum + k.due, 0),
        count: p.lines.filter((l) => l.kind === 'CHARGE').length,
        adjustmentCount: p.lines.filter((l) => l.kind === 'ADJUSTMENT').length,
        blockers: p.blockers,
      };
    });
    if (input.dryRun) return { months: monthInfo, items };

    // Confirmed pairs were skipped; it is a conflict only when nothing else was left.
    if (alreadyConfirmed.length && !plans.length) {
      throw new ConflictError('CONFLICT', 'Already confirmed.', { reason: 'SETTLEMENT_ALREADY_CONFIRMED', items: alreadyConfirmed });
    }
    // An unlinked payment may belong to any branch, so no branch's amount of that month is certain yet.
    const unmapped = monthInfo.filter((m) => m.unmappedCount > 0).map((m) => ({ month: m.month, count: m.unmappedCount }));
    if (unmapped.length) throw new ConflictError('CONFLICT', 'Unlinked payments block the confirmation.', { reason: 'SETTLEMENT_UNMAPPED', months: unmapped });
    const blocked = items.filter((i) => i.status === 'BLOCKED');
    if (blocked.length) throw new ConflictError('CONFLICT', 'Some charges block the confirmation.', { reason: 'SETTLEMENT_BLOCKED', items: blocked });
    const missing = plans.flatMap((p) => p.lines.filter((l) => l.rate == null).map((l) => ({ month: p.month, currency: l.fields.currency })));
    if (missing.length) throw new ValidationError('An exchange rate is missing.', { reason: 'RATE_REQUIRED', ...missing[0]! });
    if (input.expected) {
      const sorted = (list: Array<{ month: string; branchId: string; payToBranchKrw: number | null; dueFromBranchKrw: number | null }>) =>
        list.map((e) => [e.month, e.branchId, e.payToBranchKrw, e.dueFromBranchKrw].join()).sort().join('\n');
      if (sorted(input.expected) !== sorted(items)) throw new ConflictError('CONFLICT', 'The amounts changed since the preview.', { reason: 'SETTLEMENT_CHANGED', items });
    }

    for (const [i, p] of plans.entries()) {
      const { KRW: _, ...rates } = p.rates;
      const totals = { payToBranchKrw: items[i]!.payToBranchKrw!, dueFromBranchKrw: items[i]!.dueFromBranchKrw! };
      const [statement] = await tx
        .insert(settlementStatements)
        .values({ branchId: p.branch.id, month: p.month, rates, rateDate: p.rateDate!, ...totals, confirmedBy: principal.id, confirmedAt: clock.now() })
        .returning();
      await tx.insert(settlementStatementItems).values(
        p.lines.map((l) => {
          const krw = lineKrw(l);
          return {
            ...l.fields,
            statementId: statement!.id,
            kind: l.kind,
            originMonth: l.originMonth,
            payToBranch: decimal(Math.max(l.cents, 0)),
            dueFromBranch: decimal(Math.max(-l.cents, 0)),
            rate: l.rate!.toFixed(4),
            payToBranchKrw: krw.pay,
            dueFromBranchKrw: krw.due,
          };
        }),
      );
      await audit(tx, principal, 'SETTLEMENT_CONFIRMED', statement!, items[i]!.branchNameKo, {
        after: { status: 'CONFIRMED', rates, rateDate: p.rateDate, ...totals, count: items[i]!.count, adjustmentCount: items[i]!.adjustmentCount },
      });
    }
    return { months: monthInfo, items };
    // A real confirmation must read after it got the lock, so it cannot use a snapshot; the lock keeps statements still.
  }, input.dryRun ? SNAPSHOT : undefined);
}

function audit(tx: Parameters<typeof writeActivityLog>[0], principal: AdminPrincipal, action: string, s: Statement, name: string, changes: Record<string, unknown>, details?: string) {
  return writeActivityLog(tx, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action,
    targetType: 'SETTLEMENT_STATEMENT',
    targetId: s.id,
    targetSummary: `${name} ${s.month}`,
    changes,
    ...(details ? { details } : {}),
  });
}

/** Of these new payments, the first one deleting would lose money for. Hold SETTLEMENT_LOCK_KEY. */
export async function findUnsettledPayment(tx: Reader, paymentIds: string[]): Promise<string | undefined> {
  if (!paymentIds.length) return undefined;
  const ledger = await Ledger.load(tx);
  return paymentIds.find((id) => ledger.isPending(id));
}

/** Statements with their frozen items, by branch and month. */
async function loadStatements(db: Reader, isAdmin: boolean, where: ReturnType<typeof and>) {
  const heads = await db
    .select({ s: settlementStatements, nameI18n: branches.nameI18n, confirmedByName: adminUsers.name })
    .from(settlementStatements)
    .innerJoin(branches, eq(branches.id, settlementStatements.branchId))
    .leftJoin(adminUsers, eq(adminUsers.id, settlementStatements.confirmedBy))
    .where(where)
    .orderBy(asc(branches.displayOrder), asc(branches.slug), asc(settlementStatements.month));
  const items = heads.length
    ? await db
        .select()
        .from(settlementStatementItems)
        .where(inArray(settlementStatementItems.statementId, heads.map((h) => h.s.id)))
        // CHARGE lines first, then adjustments by the month they correct.
        .orderBy(desc(settlementStatementItems.kind), asc(settlementStatementItems.originMonth), asc(settlementStatementItems.visitDate), asc(settlementStatementItems.chargedAt))
    : [];
  return heads.map(({ s, nameI18n, confirmedByName }) => {
    const own = items.filter((i) => i.statementId === s.id);
    return {
      id: s.id,
      branchId: s.branchId,
      branchNameKo: branchName({ nameI18n }),
      month: s.month,
      status: s.status,
      rates: s.rates,
      rateDate: s.rateDate,
      amounts: sumAmounts(own.map((i) => ({ currency: i.currency, cents: signedCents(i) }))),
      payToBranchKrw: s.payToBranchKrw,
      dueFromBranchKrw: s.dueFromBranchKrw,
      confirmedAt: s.confirmedAt.toISOString(),
      confirmedByName,
      paidOn: s.paidOn,
      paidNote: isAdmin ? s.paidNote : null,
      items: own.map((i) => ({
        kind: i.kind,
        originMonth: i.originMonth,
        reservationCode: i.reservationCode,
        visitDate: i.visitDate,
        chargedAt: i.chargedAt.toISOString(),
        refundedAt: i.refundedAt?.toISOString() ?? null,
        currency: i.currency,
        captured: Number(i.captured),
        refunded: Number(i.refunded),
        fee: i.fee == null ? null : Number(i.fee),
        feeBearer: i.feeBearer,
        branchPaid: i.branchPaid,
        payToBranch: Number(i.payToBranch),
        dueFromBranch: Number(i.dueFromBranch),
        rate: Number(i.rate),
        payToBranchKrw: i.payToBranchKrw,
        dueFromBranchKrw: i.dueFromBranchKrw,
      })),
    };
  });
}

const liveStatements = (branchIds: string[], from: string, to: string) =>
  and(ne(settlementStatements.status, 'CANCELLED'), inArray(settlementStatements.branchId, branchIds), between(settlementStatements.month, from, to));

export async function getStatements(db: Db, principal: AdminPrincipal, query: { from: string; to: string; branchIds?: string | undefined; branchId?: string | undefined }) {
  if (query.from > query.to) throw new ValidationError('from must not be after to.', { field: 'from' });
  return loadStatements(db, principal.role === 'ADMIN', liveStatements(resolveAllowedBranchFilter(principal, query.branchIds, query.branchId), query.from, query.to));
}

/** 8.5.1 list plus the state of its months and every charge still without a branch. */
export async function getSettlementOverview(db: Db, principal: AdminPrincipal, query: Parameters<typeof getSettlements>[2], clock: ClockPort) {
  const isAdmin = principal.role === 'ADMIN';
  return db.transaction(async (tx) => {
    const settlements = await getSettlements(tx, principal, query);
    const allowed = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
    const month = monthOf(query.from);
    const statements = await loadStatements(tx, isAdmin, liveStatements(allowed, month, monthOf(query.to)));
    const lastEnded = lastEndedMonth(clock);
    const covers = (m: string) => query.from <= `${m}-01` && monthOf(addDaysYmd(query.to, 1)) > m;
    // Adjustments alone are confirmed in the last ended month, so a longer view needs that one.
    const openMonth = [lastEnded, ...(month < lastEnded && monthOf(query.to) === month ? [month] : [])].find(covers);
    const ledger = statements.length || openMonth ? await Ledger.load(tx) : null;
    const changed = new Map<string, number>();
    for (const branchId of new Set(statements.map((s) => s.branchId))) {
      const { lines, blockers } = ledger!.adjustments(branchId, '9999-12', {});
      for (const { originMonth } of [...lines, ...blockers]) changed.set(`${branchId}:${originMonth}`, (changed.get(`${branchId}:${originMonth}`) ?? 0) + 1);
    }
    const pendingAdjustments = (openMonth ? allowed : [])
      .filter((branchId) => !ledger!.isConfirmed(branchId, openMonth!))
      .map((branchId) => {
        const earlier = ledger!.plan(branchId, openMonth!, {}, lastEnded)?.earlier;
        return { month: openMonth!, branchId, count: earlier ? earlier.lines.length + earlier.blockers.length : 0 };
      })
      .filter((p) => p.count > 0);
    return {
      ...settlements,
      statements: statements.map(({ items: _, ...s }) => ({ ...s, changedCount: changed.get(`${s.branchId}:${s.month}`) ?? 0 })),
      pendingAdjustments,
      unmapped: isAdmin ? await countUnmapped(tx, query) : null,
    };
  }, SNAPSHOT);
}

/** Month board: where every month stands. `unconfirmed` is what a confirm preview of that month alone lists. */
export async function getSettlementMonths(db: Db, principal: AdminPrincipal, clock: ClockPort) {
  const isAdmin = principal.role === 'ADMIN';
  const allowed = resolveAllowedBranchFilter(principal);
  const currentMonth = monthOf(formatKstDate(clock.now()));
  const lastEnded = lastEndedMonth(clock);
  return db.transaction(async (tx) => {
    const ledger = await Ledger.load(tx);
    const statements = await tx
      .select({ month: settlementStatements.month, status: settlementStatements.status })
      .from(settlementStatements)
      .where(and(ne(settlementStatements.status, 'CANCELLED'), inArray(settlementStatements.branchId, allowed)));
    const unmapped = isAdmin ? ledger.live.filter((r) => r.mapping === 'UNMAPPED').map((r) => monthOf(r.settlementDate)) : [];
    const own = ledger.live.filter((r) => r.mapping !== 'EXCLUDED' && r.branchId && allowed.includes(r.branchId)).map((r) => monthOf(r.settlementDate));

    const months: string[] = [];
    const first = [...unmapped, ...own, ...statements.map((s) => s.month), currentMonth].sort()[0]!;
    for (let m = first; m <= currentMonth; m = monthOf(addDaysYmd(`${m}-01`, 31))) months.push(m);
    months.push(...[...new Set(unmapped)].filter((m) => m > currentMonth).sort());

    const statementCount = (month: string, status: Statement['status']) => statements.filter((s) => s.month === month && s.status === status).length;
    return {
      unmappedTotal: isAdmin ? unmapped.length : null,
      months: months.map((month) => {
        const ended = month <= lastEnded;
        return {
          month,
          payments: [...own, ...unmapped].filter((m) => m === month).length,
          unmapped: isAdmin ? unmapped.filter((m) => m === month).length : null,
          unconfirmed: ended ? allowed.filter((id) => !ledger.isConfirmed(id, month) && ledger.plan(id, month, {}, lastEnded)).length : 0,
          confirmed: statementCount(month, 'CONFIRMED'),
          paid: statementCount(month, 'PAID'),
          ended,
        };
      }),
    };
  }, SNAPSHOT);
}

async function countUnmapped(db: Reader, period: { from: string; to: string }) {
  const c = legacyReservationPayments;
  const year = sql<number>`EXTRACT(YEAR FROM ${legacySettlementDate})::int`;
  const years = await db
    .select({ year, count: sql<number>`count(*)::int`, inPeriod: sql<number>`(count(*) FILTER (WHERE ${between(legacySettlementDate, period.from, period.to)}))::int` })
    .from(c)
    .leftJoin(reservations, eq(reservations.id, c.reservationId))
    .where(and(sql`${c.branchId} IS NULL`, eq(c.excluded, false)))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  return {
    total: years.reduce((sum, y) => sum + y.count, 0),
    inPeriod: years.reduce((sum, y) => sum + y.inPeriod, 0),
    years: years.map(({ year, count }) => ({ year, count })),
  };
}

export type StatementAction = { type: 'pay'; paidOn: string; note?: string | null | undefined } | { type: 'unpay' | 'cancel'; reason: string };

/** One action on one or more statements: all of them change, or none. */
export async function changeStatements(db: Db, principal: AdminPrincipal, ids: string[], action: StatementAction, clock: ClockPort) {
  if (action.type === 'pay' && !isValidYmd(action.paidOn)) throw new ValidationError('Invalid date.', { field: 'paidOn' });
  return db.transaction(async (tx) => {
    await acquireAdvisoryLocks(tx, [SETTLEMENT_LOCK_KEY]);
    // Newest first: a later month may hold adjustments that keep an earlier one from being cancelled.
    const all = await tx.select().from(settlementStatements).where(inArray(settlementStatements.id, ids)).orderBy(desc(settlementStatements.month));
    if (all.length !== new Set(ids).size) throw new NotFoundError('Settlement statement not found.');
    const expected = action.type === 'unpay' ? 'PAID' : 'CONFIRMED';
    const next: Partial<Statement> =
      action.type === 'pay'
        ? { status: 'PAID', paidOn: action.paidOn, paidNote: action.note || null, paidBy: principal.id }
        : action.type === 'unpay'
          ? { status: 'CONFIRMED', paidOn: null, paidNote: null, paidBy: null }
          : { status: 'CANCELLED', cancelReason: action.reason, cancelledBy: principal.id, cancelledAt: clock.now() };
    for (const before of all) {
      if (before.status !== expected) throw new ConflictError('CONFLICT', `The statement is ${before.status}.`, { reason: 'SETTLEMENT_STATUS', status: before.status });
      if (action.type === 'cancel') await assertCancellable(tx, before);
      await tx.update(settlementStatements).set(next).where(eq(settlementStatements.id, before.id));
    }
    const changed = await loadStatements(tx, true, inArray(settlementStatements.id, ids));
    for (const before of all) {
      const statement = changed.find((s) => s.id === before.id)!;
      await audit(
        tx,
        principal,
        { pay: 'SETTLEMENT_PAID', unpay: 'SETTLEMENT_UNPAID', cancel: 'SETTLEMENT_CANCELLED' }[action.type],
        before,
        statement.branchNameKo,
        { before: { status: before.status, paidOn: before.paidOn }, after: { status: statement.status, paidOn: statement.paidOn } },
        action.type === 'pay' ? undefined : action.reason,
      );
    }
    return changed;
  });
}

/** Refused when a payment is gone, or when a later statement corrects this month or a charge in it: it was computed from these numbers. */
async function assertCancellable(tx: Reader, s: Statement): Promise<void> {
  const i = settlementStatementItems;
  const own = await tx.select({ legacy: i.legacyPaymentId, fresh: i.paymentId }).from(i).where(eq(i.statementId, s.id));
  // Confirming again could not bring back a payment that is gone.
  if (own.some((o) => !o.legacy && !o.fresh)) throw new ConflictError('CONFLICT', 'A payment in this statement was deleted.', { reason: 'SETTLEMENT_PAYMENT_DELETED' });
  const ids = (pick: (o: (typeof own)[number]) => string | null) => own.map(pick).filter((v) => v != null);
  const [later] = await tx
    .select({ month: settlementStatements.month })
    .from(i)
    .innerJoin(settlementStatements, eq(settlementStatements.id, i.statementId))
    .where(
      and(
        eq(settlementStatements.branchId, s.branchId),
        ne(settlementStatements.status, 'CANCELLED'),
        gt(settlementStatements.month, s.month),
        eq(i.kind, 'ADJUSTMENT'),
        or(eq(i.originMonth, s.month), inArray(i.legacyPaymentId, ids((o) => o.legacy)), inArray(i.paymentId, ids((o) => o.fresh))),
      ),
    )
    .orderBy(asc(settlementStatements.month))
    .limit(1);
  if (later) throw new ConflictError('CONFLICT', 'A later statement adjusts this one.', { reason: 'SETTLEMENT_ADJUSTED_LATER', month: later.month });
}
