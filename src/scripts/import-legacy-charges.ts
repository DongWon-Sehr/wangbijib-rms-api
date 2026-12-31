// Loads the real legacy deposit payments into legacy_reservation_payments (payment-and-deposit-policy.md 7.1.2).
// Read-only at Stripe and PayPal. Dry run by default; --apply writes. Re-running is safe: it refreshes amounts and refunds
// and never touches what staff decided. Output has no names or emails.
// Eximbay has no usable API: its charges come from a file (--eximbay), which also works without Stripe and PayPal keys.
// Run in the api container: node dist/scripts/import-legacy-charges.js [--apply] [--confirm <json>] [--eximbay <json>]
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { PayPalPaymentAdapter } from '../adapters/paypal/paypal.adapter.js';
import { StripePaymentAdapter } from '../adapters/stripe/stripe.adapter.js';
import { createDb, type Db } from '../infra/db/client.js';
import {
  activityLogs,
  branches,
  FEE_BEARERS,
  isStaffVisibleStatus,
  legacyReservationPayments,
  reservationPayments,
  reservations,
  type ChargeMatchMethod,
  type LegacyChargeSource,
} from '../infra/db/schema/index.js';
import { safeErrorText } from '../infra/logger/safe-error.js';
import { isValidYmd, kstDateTimeToUtc } from '../modules/slots/policy.js';

const DAY_MS = 86_400_000;
const PAYPAL_WINDOW_MS = 31 * DAY_MS;
// PayPal answers for the last 3 years; the legacy site took no deposit before 2024.
const PAYPAL_HISTORY_MS = 3 * 365 * DAY_MS;
const LEGACY_START_MS = Date.parse('2024-01-01T00:00:00Z');

/** One captured legacy payment as the provider reports it. Amounts are decimal strings in `currency`. */
export interface ProviderCharge {
  source: LegacyChargeSource;
  externalId: string;
  chargedAt: Date;
  refundedAt: Date | null;
  currency: string;
  gross: string;
  refundedAmount: string;
  fee: string | null;
  feeReturned: string;
  customerName: string | null;
  customerEmail: string | null;
  /** Eximbay file only, first load only. */
  branchPaid?: boolean;
}

export interface StripeCharge {
  id: string;
  status: string;
  captured: boolean;
  created: number;
  currency: string;
  amount: number;
  amount_captured?: number;
  amount_refunded: number;
  metadata?: Record<string, string> | null;
  receipt_email?: string | null;
  billing_details?: { name?: string | null; email?: string | null } | null;
  balance_transaction?: { fee: number; currency: string } | string | null;
  refunds?: { data: Array<{ created: number; status?: string | null }> } | null;
}
export interface StripeAdjustment {
  amount: number;
  currency: string;
  description?: string | null;
}
export interface PayPalTransaction {
  transaction_info: {
    transaction_id: string;
    paypal_reference_id?: string;
    transaction_event_code: string;
    transaction_status: string;
    transaction_initiation_date: string;
    transaction_amount: { currency_code: string; value: string };
    fee_amount?: { currency_code: string; value: string };
  };
  payer_info?: { email_address?: string; payer_name?: { alternate_full_name?: string; given_name?: string; surname?: string } };
}

const blankToNull = (v: string | null | undefined) => v?.trim() || null;
const cents = (v: string) => Math.round(Number(v) * 100);
const decimal = (c: number) => (c / 100).toFixed(2);
// Stripe amounts are in the currency's smallest unit: cents for USD, whole won and yen.
const fromMinor = (n: number, currency: string) =>
  (n / 10 ** new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!).toFixed(2);

export function mapStripeCharges(charges: StripeCharge[], adjustments: StripeAdjustment[]): ProviderCharge[] {
  // The Squarespace part of the fee comes back as its own balance transaction, one per refund.
  const returned = new Map<string, number>();
  for (const a of adjustments) {
    const id = /^Application fee refund for (\w+)/.exec(a.description ?? '')?.[1];
    if (id) returned.set(`${id}:${a.currency}`, (returned.get(`${id}:${a.currency}`) ?? 0) + a.amount);
  }
  return charges
    .filter((c) => c.captured && c.status === 'succeeded' && !c.metadata?.reference_id)
    .map((c) => {
      const bt = typeof c.balance_transaction === 'object' ? c.balance_transaction : null;
      const refundTimes = (c.refunds?.data ?? []).filter((r) => r.status !== 'failed' && r.status !== 'canceled').map((r) => r.created * 1000);
      return {
        source: 'stripe',
        externalId: c.id,
        chargedAt: new Date(c.created * 1000),
        refundedAt: c.amount_refunded > 0 && refundTimes.length ? new Date(Math.max(...refundTimes)) : null,
        currency: c.currency.toUpperCase(),
        gross: fromMinor(c.amount_captured ?? c.amount, c.currency),
        refundedAmount: fromMinor(c.amount_refunded, c.currency),
        // A fee settled in another currency cannot be stored next to this amount: unknown.
        fee: bt && bt.currency === c.currency ? fromMinor(bt.fee, c.currency) : null,
        feeReturned: fromMinor(returned.get(`${c.id}:${c.currency}`) ?? 0, c.currency),
        customerName: blankToNull(c.billing_details?.name),
        customerEmail: blankToNull(c.billing_details?.email) ?? blankToNull(c.receipt_email),
      };
    });
}

export interface SentBack {
  externalId: string;
  sentAt: string;
  currency: string;
  amount: string;
  /** Earlier payments of the same amount and currency that show no refund. */
  possiblePayments: string[];
}

export function mapPayPalTransactions(rows: PayPalTransaction[]): { charges: ProviderCharge[]; sentBack: SentBack[] } {
  const done = [...new Map(rows.filter((r) => r.transaction_info.transaction_status === 'S').map((r) => [r.transaction_info.transaction_id, r])).values()];
  const refunds = new Map<string, { amount: number; at: number }>();
  for (const { transaction_info: t } of done) {
    if (t.transaction_event_code !== 'T1107' || !t.paypal_reference_id) continue;
    const key = `${t.paypal_reference_id}:${t.transaction_amount.currency_code}`;
    const prev = refunds.get(key);
    refunds.set(key, {
      amount: (prev?.amount ?? 0) + Math.abs(cents(t.transaction_amount.value)),
      at: Math.max(prev?.at ?? 0, Date.parse(t.transaction_initiation_date)),
    });
  }
  const charges = done
    .filter(({ transaction_info: t }) => t.transaction_event_code.startsWith('T00') && Number(t.transaction_amount.value) > 0)
    .map(({ transaction_info: t, payer_info: payer }): ProviderCharge => {
      const currency = t.transaction_amount.currency_code;
      const refund = refunds.get(`${t.transaction_id}:${currency}`);
      const name = payer?.payer_name;
      return {
        source: 'paypal',
        externalId: t.transaction_id,
        chargedAt: new Date(t.transaction_initiation_date),
        refundedAt: refund ? new Date(refund.at) : null,
        currency,
        gross: decimal(cents(t.transaction_amount.value)),
        refundedAmount: decimal(refund?.amount ?? 0),
        fee: t.fee_amount?.currency_code === currency ? decimal(Math.abs(cents(t.fee_amount.value))) : null,
        // PayPal keeps the whole fee on a refund.
        feeReturned: '0.00',
        customerName: blankToNull(name?.alternate_full_name) ?? blankToNull([name?.given_name, name?.surname].filter(Boolean).join(' ')),
        customerEmail: blankToNull(payer?.email_address),
      };
    });
  const sentBack = done
    .filter(({ transaction_info: t }) => t.transaction_event_code === 'T0011' && Number(t.transaction_amount.value) < 0)
    .map(({ transaction_info: t }) => {
      const amount = decimal(Math.abs(cents(t.transaction_amount.value)));
      const sentAt = new Date(t.transaction_initiation_date);
      return {
        externalId: t.transaction_id,
        sentAt: sentAt.toISOString(),
        currency: t.transaction_amount.currency_code,
        amount,
        possiblePayments: charges
          .filter((c) => c.currency === t.transaction_amount.currency_code && c.gross === amount && c.chargedAt < sentAt && c.refundedAmount === '0.00')
          .map((c) => c.externalId),
      };
    });
  return { charges, sentBack };
}

/** An imported reservation with its legacy deposit (USD). */
export interface MatchReservation {
  id: string;
  reservationCode: string;
  branchId: string;
  guestName: string;
  guestEmail: string;
  memo: string;
  deposit: string;
  requestedAt: Date;
}

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// A single word ("Kim") is too weak to look for inside free text.
function memoNames(memo: string, name: string): boolean {
  if (!name.includes(' ')) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(norm(memo));
}

type ChargeIdentity = Pick<ProviderCharge, 'chargedAt' | 'currency' | 'gross' | 'customerName' | 'customerEmail'>;

/** Links only on identity + equal amount + exactly one reservation; everything else comes back as candidates to check. */
export function matchCharge(
  charge: ChargeIdentity,
  all: MatchReservation[],
): { match: { reservation: MatchReservation; method: ChargeMatchMethod } | null; candidates: Array<{ reservationCode: string; reason: string }> } {
  const name = norm(charge.customerName ?? '');
  const email = norm(charge.customerEmail ?? '');
  const sameAmount = (r: MatchReservation) => charge.currency === 'USD' && cents(r.deposit) === cents(charge.gross);
  const methods: Array<[ChargeMatchMethod, (r: MatchReservation) => boolean]> = [
    ['email', (r) => email !== '' && norm(r.guestEmail) === email],
    ['name', (r) => name !== '' && norm(r.guestName) === name],
    ['memo_name', (r) => memoNames(r.memo, name)],
  ];
  const candidates = new Map<string, string>();
  for (const [method, test] of methods) {
    const hits = all.filter(test);
    const exact = hits.filter(sameAmount);
    if (exact.length === 1) return { match: { reservation: exact[0]!, method }, candidates: [] };
    for (const r of hits) {
      if (!candidates.has(r.reservationCode)) candidates.set(r.reservationCode, `${method}${exact.includes(r) ? '' : ', amount differs'}`);
    }
    // Several equally good reservations: a weaker method must not decide between them.
    if (exact.length > 1) break;
  }
  for (const r of all) {
    if (sameAmount(r) && !candidates.has(r.reservationCode) && Math.abs(r.requestedAt.getTime() - charge.chargedAt.getTime()) <= 3 * DAY_MS) {
      candidates.set(r.reservationCode, 'date and amount only');
    }
  }
  return { match: null, candidates: [...candidates].map(([reservationCode, reason]) => ({ reservationCode, reason })) };
}

/** --confirm file: provider transaction id → what a person decided. Used until the charge has a decision in the DB. */
export const confirmSchema = z.record(
  z.string(),
  z
    .strictObject({
      reservationCode: z.string().optional(),
      branch: z.string().optional().describe('branch slug, for a charge without a reservation'),
      exclude: z.literal(true).optional(),
      note: z.string().trim().min(1).max(1000).optional(),
      manualRefund: z
        .strictObject({ amount: z.number().positive().multipleOf(0.01), refundedAt: z.string().refine(isValidYmd, 'YYYY-MM-DD') })
        .optional(),
      feeBearer: z.enum(FEE_BEARERS).optional(),
    })
    .refine((c) => [c.reservationCode, c.branch, c.exclude].filter((v) => v !== undefined).length <= 1, 'one of reservationCode, branch, exclude')
    .refine((c) => !c.exclude || c.note, 'exclude needs a note')
    .refine((c) => c.reservationCode || c.branch || c.exclude || c.manualRefund || c.feeBearer, 'empty entry'),
);
export type Confirm = z.infer<typeof confirmSchema>;

const amountSchema = z.number().min(0).multipleOf(0.01);
const whenSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
/** --eximbay file. */
export const eximbaySchema = z
  .array(
    z
      .strictObject({
        externalId: z.string().trim().min(1),
        chargedAt: whenSchema,
        refundedAt: whenSchema.nullable(),
        currency: z.string().regex(/^[A-Z]{3}$/),
        gross: amountSchema.positive(),
        refundedAmount: amountSchema,
        fee: amountSchema.nullable(),
        feeReturned: amountSchema,
        branchPaid: z.boolean(),
        feeBearer: z.enum(FEE_BEARERS).optional(),
        customerName: z.string().optional(),
        reservationCode: z.string().optional(),
        note: z.string().trim().min(1).max(1000).optional(),
      })
      .refine((c) => c.refundedAmount <= c.gross && (c.fee ?? 0) <= c.gross, 'refund or fee over the charged amount')
      .refine((c) => c.feeReturned <= (c.fee ?? 0), 'feeReturned over the fee'),
  )
  .refine((list) => new Set(list.map((c) => c.externalId)).size === list.length, 'duplicate externalId');

/** A file entry is a charge plus what a person decided: reservation, note, fee bearer. */
export function mapEximbayCharges(entries: z.infer<typeof eximbaySchema>): { charges: ProviderCharge[]; confirm: Confirm } {
  return {
    charges: entries.map((e) => ({
      source: 'eximbay',
      externalId: e.externalId,
      chargedAt: new Date(e.chargedAt),
      refundedAt: e.refundedAt ? new Date(e.refundedAt) : null,
      currency: e.currency,
      gross: e.gross.toFixed(2),
      refundedAmount: e.refundedAmount.toFixed(2),
      fee: e.fee?.toFixed(2) ?? null,
      feeReturned: e.feeReturned.toFixed(2),
      customerName: blankToNull(e.customerName),
      customerEmail: null,
      branchPaid: e.branchPaid,
    })),
    confirm: Object.fromEntries(
      entries
        .filter((e) => e.reservationCode || e.note || e.feeBearer)
        .map(({ externalId, reservationCode, note, feeBearer }) => [
          externalId,
          { ...(reservationCode ? { reservationCode } : {}), ...(note ? { note } : {}), ...(feeBearer ? { feeBearer } : {}) },
        ]),
    ),
  };
}

/** --confirm wins over the Eximbay file, field by field; its branch or exclusion also replaces the file's reservation. */
export function mergeConfirm(file: Confirm, confirm: Confirm): Confirm {
  const merged = { ...file };
  for (const [id, entry] of Object.entries(confirm)) {
    const { reservationCode, ...rest } = file[id] ?? {};
    merged[id] = { ...rest, ...(reservationCode && !entry.branch && !entry.exclude ? { reservationCode } : {}), ...entry };
  }
  return merged;
}

type ChargeRow = typeof legacyReservationPayments.$inferSelect;
type Mapping = Partial<
  Pick<typeof legacyReservationPayments.$inferInsert, 'reservationId' | 'branchId' | 'excluded' | 'matchMethod' | 'note' | 'manualRefundAmount' | 'manualRefundedAt' | 'feeBearer'>
>;

/** Provider-owned columns to refresh, or null when nothing changed. A known fee is never replaced by an unknown one.
 * An Eximbay fee is editable on the settlement screen, so after the first load the file no longer changes it. */
export function refreshedAmounts(row: ChargeRow, c: ProviderCharge) {
  const next = {
    gross: c.gross,
    refundedAmount: c.refundedAmount,
    refundedAt: c.refundedAt ?? (cents(c.refundedAmount) > 0 ? row.refundedAt : null),
    fee: row.source === 'eximbay' ? row.fee : (c.fee ?? row.fee),
    // Never more than the fee staff typed in.
    feeReturned: row.source === 'eximbay' && row.fee != null && cents(c.feeReturned) > cents(row.fee) ? row.fee : c.feeReturned,
  };
  const same =
    next.gross === row.gross &&
    next.refundedAmount === row.refundedAmount &&
    next.refundedAt?.getTime() === row.refundedAt?.getTime() &&
    next.fee === row.fee &&
    next.feeReturned === row.feeReturned;
  return same ? null : next;
}

export async function importLegacyCharges(db: Db, provider: { charges: ProviderCharge[]; sentBack: SentBack[] }, confirm: Confirm, apply: boolean) {
  const target = alias(reservations, 'target');
  const [captures, deposits, branchRows, existingRows, staffSaves, transfers] = await Promise.all([
    db.select({ id: reservationPayments.captureId }).from(reservationPayments).where(isNotNull(reservationPayments.captureId)),
    db
      .select({ reservation: reservations, deposit: reservationPayments.authorizedAmount })
      .from(reservationPayments)
      .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
      .where(and(eq(reservationPayments.provider, 'legacy_squarespace'), isNull(reservations.anonymizedAt))),
    db.select({ id: branches.id, slug: branches.slug }).from(branches),
    db.select().from(legacyReservationPayments),
    db.select({ id: activityLogs.targetId }).from(activityLogs).where(eq(activityLogs.targetType, 'SETTLEMENT_CHARGE')),
    db
      .select({ from: reservations.id, id: target.id, branchId: target.branchId, reservationCode: target.reservationCode })
      .from(reservations)
      .innerJoin(target, eq(target.id, reservations.transferredToReservationId)),
  ]);
  const movedTo = new Map(transfers.map((t) => [t.from, t]));
  /** The deposit stays on the cancelled reservation of a branch transfer; its charge belongs to the one that took over. */
  const current = (r: { id: string; branchId: string }): { id: string; branchId: string } => {
    const next = movedTo.get(r.id);
    return next ? current(next) : r;
  };
  const savedByStaff = new Set(staffSaves.map((l) => l.id));
  // Second guard besides Stripe's metadata, and the only one for PayPal: a capture of the new system is not legacy.
  const ours = new Set(captures.map((c) => c.id));
  const charges = provider.charges.filter((c) => !ours.has(c.externalId));
  const matchable = deposits.map(
    ({ reservation: r, deposit }): MatchReservation => ({
      id: r.id,
      reservationCode: r.reservationCode,
      branchId: r.branchId,
      guestName: r.guestName,
      guestEmail: r.guestEmail,
      memo: [r.internalNotes, r.privateNotes].filter(Boolean).join('\n'),
      deposit,
      requestedAt: r.createdAt,
    }),
  );
  const existing = new Map(existingRows.map((r) => [r.externalId, r]));

  // The whole confirm file is checked before anything is written.
  const codes = Object.values(confirm).flatMap((c) => c.reservationCode ?? []);
  const confirmed = new Map(
    (codes.length ? await db.select().from(reservations).where(inArray(reservations.reservationCode, codes)) : [])
      .filter((r) => isStaffVisibleStatus(r.status))
      .map((r) => [r.reservationCode, r]),
  );
  const branchBySlug = new Map(branchRows.map((b) => [b.slug, b.id]));
  const errors: string[] = [];
  for (const [id, entry] of Object.entries(confirm)) {
    const charge = charges.find((c) => c.externalId === id);
    if (!charge) errors.push(`${id}: no such legacy charge`);
    if (entry.reservationCode && !confirmed.has(entry.reservationCode)) errors.push(`${id}: reservation ${entry.reservationCode} not found`);
    if (entry.branch && !branchBySlug.has(entry.branch)) errors.push(`${id}: branch ${entry.branch} not found`);
    if (charge && entry.manualRefund && cents(charge.refundedAmount) + Math.round(entry.manualRefund.amount * 100) > cents(charge.gross)) {
      errors.push(`${id}: refunds exceed the charged amount`);
    }
  }
  for (const c of charges) {
    const source = existing.get(c.externalId)?.source;
    if (source && source !== c.source) errors.push(`${c.externalId}: already stored as a ${source} charge`);
  }
  if (errors.length) throw new Error(`Input rejected:\n  ${errors.join('\n  ')}`);

  const mappingOf = (c: ProviderCharge, row: ChargeRow | undefined) => {
    const entry = confirm[c.externalId];
    const mapping: Mapping = {};
    let candidates: Array<{ reservationCode: string; reason: string }> = [];
    // BRANCH is also the default, so only the audit log tells whether a person chose it on the settlement screen.
    const untouched = !row || !savedByStaff.has(row.id);
    // Owner's decision 2026.12.31: HQ bore the fees of the PayPal and Eximbay deposits; the branch bears those of Squarespace (Stripe).
    const feeBearer = entry?.feeBearer ?? (c.source === 'stripe' ? 'BRANCH' : 'HQ');
    if (untouched && feeBearer !== (row?.feeBearer ?? 'BRANCH')) mapping.feeBearer = feeBearer;
    if (row?.matchMethod === 'manual') return { mapping, candidates };
    if (untouched && entry?.manualRefund && row?.manualRefundAmount == null) {
      mapping.manualRefundAmount = entry.manualRefund.amount.toFixed(2);
      mapping.manualRefundedAt = kstDateTimeToUtc(entry.manualRefund.refundedAt, '00:00');
    }
    if (entry?.note && row?.note == null) mapping.note = entry.note;
    if (entry?.reservationCode) {
      const r = current(confirmed.get(entry.reservationCode)!);
      Object.assign(mapping, { reservationId: r.id, branchId: r.branchId, excluded: false, matchMethod: 'manual' });
    } else if (entry?.branch) {
      Object.assign(mapping, { reservationId: null, branchId: branchBySlug.get(entry.branch)!, excluded: false, matchMethod: 'manual' });
    } else if (entry?.exclude) {
      Object.assign(mapping, { reservationId: null, branchId: null, excluded: true, matchMethod: 'manual' });
    } else if (!row?.matchMethod) {
      const found = matchCharge(c, matchable);
      candidates = found.candidates;
      if (found.match) {
        const r = current(found.match.reservation);
        Object.assign(mapping, { reservationId: r.id, branchId: r.branchId, matchMethod: found.match.method });
      }
    }
    return { mapping, candidates };
  };

  const codeById = new Map([...confirmed.values(), ...matchable, ...transfers].map((r) => [r.id, r.reservationCode]));
  const report = {
    mode: apply ? 'apply' : 'dry-run',
    charges: charges.length,
    newSystemSkipped: provider.charges.length - charges.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    totals: {} as Record<string, { count: number; gross: string; refunded: string; fee: string; feeReturned: string }>,
    linked: [] as Array<{ externalId: string; reservationCode: string | null; method: string }>,
    unmapped: [] as Array<{ externalId: string; chargedAt: string; currency: string; gross: string; candidates: Array<{ reservationCode: string; reason: string }> }>,
    feeUnknown: charges.filter((c) => c.fee == null).map((c) => c.externalId),
    /** Provider refund + the refund staff typed in is more than was paid: fix it on the settlement screen. */
    refundsExceedCharge: [] as string[],
    sentBackByHand: provider.sentBack,
  };
  for (const c of charges) {
    const key = `${c.source} ${c.currency}`;
    const t = report.totals[key] ?? { count: 0, gross: '0', refunded: '0', fee: '0', feeReturned: '0' };
    report.totals[key] = {
      count: t.count + 1,
      gross: decimal(cents(t.gross) + cents(c.gross)),
      refunded: decimal(cents(t.refunded) + cents(c.refundedAmount)),
      fee: decimal(cents(t.fee) + cents(c.fee ?? '0')),
      feeReturned: decimal(cents(t.feeReturned) + cents(c.feeReturned)),
    };
  }

  await db.transaction(async (tx) => {
    for (const c of charges) {
      // Locked so a mapping staff save meanwhile is seen, not overwritten.
      const row =
        apply && existing.has(c.externalId)
          ? (await tx.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.externalId, c.externalId)).for('update'))[0]
          : existing.get(c.externalId);
      const { mapping, candidates } = mappingOf(c, row);
      if (!row) {
        if (apply) await tx.insert(legacyReservationPayments).values({ ...c, ...mapping });
        report.inserted += 1;
      } else {
        const amounts = refreshedAmounts(row, c);
        if (amounts || Object.keys(mapping).length) {
          if (apply) await tx.update(legacyReservationPayments).set({ ...amounts, ...mapping, updatedAt: new Date() }).where(eq(legacyReservationPayments.id, row.id));
          report.updated += 1;
        } else report.unchanged += 1;
      }
      const now = { ...row, ...mapping };
      if (cents(c.refundedAmount) + cents(now.manualRefundAmount ?? '0') > cents(c.gross)) report.refundsExceedCharge.push(c.externalId);
      if (mapping.reservationId) {
        report.linked.push({ externalId: c.externalId, reservationCode: codeById.get(mapping.reservationId) ?? null, method: mapping.matchMethod! });
      } else if (!now.reservationId && !now.branchId && !now.excluded) {
        report.unmapped.push({ externalId: c.externalId, chargedAt: c.chargedAt.toISOString(), currency: c.currency, gross: c.gross, candidates });
      }
    }
  });
  return report;
}

/** Consecutive request windows of at most 31 days. */
export function payPalWindows(now: Date): Array<{ start: string; end: string }> {
  const out = [];
  // A day inside the 3-year limit, so a slow run does not cross it.
  for (let at = Math.max(LEGACY_START_MS, now.getTime() - PAYPAL_HISTORY_MS + DAY_MS); at < now.getTime(); at += PAYPAL_WINDOW_MS) {
    out.push({ start: new Date(at).toISOString(), end: new Date(Math.min(at + PAYPAL_WINDOW_MS - 1000, now.getTime())).toISOString() });
  }
  return out;
}

export async function fetchStripeCharges(stripe: Pick<StripePaymentAdapter, 'get'>): Promise<ProviderCharge[]> {
  const list = async <T extends { id: string }>(path: string, params: Record<string, string>) => {
    const out: T[] = [];
    for (;;) {
      const last = out.at(-1)?.id;
      const page = await stripe.get<{ data: T[]; has_more: boolean }>(path, { limit: 100, ...params, ...(last ? { starting_after: last } : {}) });
      out.push(...page.data);
      if (!page.has_more || !page.data.length) return out;
    }
  };
  const charges = await list<StripeCharge>('/v1/charges', { 'expand[0]': 'data.balance_transaction', 'expand[1]': 'data.refunds' });
  const adjustments = await list<StripeAdjustment & { id: string }>('/v1/balance_transactions', { type: 'adjustment' });
  return mapStripeCharges(charges, adjustments);
}

export async function fetchPayPalTransactions(paypal: Pick<PayPalPaymentAdapter, 'get'>, now: Date): Promise<PayPalTransaction[]> {
  const out: PayPalTransaction[] = [];
  for (const w of payPalWindows(now)) {
    for (let page = 1, pages = 1; page <= pages; page++) {
      const query = new URLSearchParams({ start_date: w.start, end_date: w.end, fields: 'transaction_info,payer_info', page_size: '500', page: String(page) });
      const res = await paypal.get<{ transaction_details?: PayPalTransaction[]; total_pages?: number }>(`/v1/reporting/transactions?${query}`);
      out.push(...(res.transaction_details ?? []));
      pages = res.total_pages ?? 1;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false }, confirm: { type: 'string' }, eximbay: { type: 'string' } } });
  const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
  const { DATABASE_URL, STRIPE_SECRET_KEY, PAYPAL_ENV, PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
  const eximbay = mapEximbayCharges(values.eximbay ? eximbaySchema.parse(await readJson(values.eximbay)) : []);
  const confirm = mergeConfirm(eximbay.confirm, values.confirm ? confirmSchema.parse(await readJson(values.confirm)) : {});

  const skippedProviders = [...(STRIPE_SECRET_KEY ? [] : ['stripe']), ...(PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET ? [] : ['paypal'])];
  if (skippedProviders.length && !values.eximbay) {
    throw new Error('STRIPE_SECRET_KEY, PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are required without --eximbay');
  }
  const stripeCharges = STRIPE_SECRET_KEY ? await fetchStripeCharges(new StripePaymentAdapter(STRIPE_SECRET_KEY)) : [];
  const paypal = mapPayPalTransactions(
    PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET
      ? await fetchPayPalTransactions(new PayPalPaymentAdapter(PAYPAL_ENV === 'live' ? 'live' : 'sandbox', PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET), new Date())
      : [],
  );
  const { db, close } = createDb(DATABASE_URL);
  try {
    const charges = [...stripeCharges, ...paypal.charges, ...eximbay.charges];
    const report = await importLegacyCharges(db, { charges, sentBack: paypal.sentBack }, confirm, values.apply);
    console.log(JSON.stringify({ skippedProviders, ...report }, null, 2));
  } finally {
    await close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main().catch((err: unknown) => {
    // A failed query's own message lists its parameters, names and emails included.
    console.error(safeErrorText(err));
    process.exitCode = 1;
  });
}
