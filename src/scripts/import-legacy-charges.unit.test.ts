import { describe, expect, it } from 'vitest';
import {
  confirmSchema,
  eximbaySchema,
  fetchPayPalTransactions,
  fetchStripeCharges,
  mapEximbayCharges,
  mapPayPalTransactions,
  mapStripeCharges,
  matchCharge,
  mergeConfirm,
  payPalWindows,
  type MatchReservation,
  type PayPalTransaction,
  type StripeCharge,
} from './import-legacy-charges.js';

const at = (iso: string) => Date.parse(iso) / 1000;
const charge = (over: Partial<StripeCharge> = {}): StripeCharge => ({
  id: 'ch_a',
  status: 'succeeded',
  captured: true,
  created: at('2026-07-01T00:00:00Z'),
  currency: 'usd',
  amount: 10000,
  amount_captured: 10000,
  amount_refunded: 0,
  metadata: {},
  billing_details: { name: ' Test Payer ', email: null },
  receipt_email: 'payer@example.com',
  balance_transaction: { fee: 770, currency: 'usd' },
  refunds: { data: [] },
  ...over,
});
const tx = (id: string, code: string, value: string, over: Partial<PayPalTransaction['transaction_info']> = {}): PayPalTransaction => ({
  transaction_info: {
    transaction_id: id,
    transaction_event_code: code,
    transaction_status: 'S',
    transaction_initiation_date: '2026-01-10T03:00:00+0000',
    transaction_amount: { currency_code: 'USD', value },
    ...over,
  },
  payer_info: { email_address: 'payer@example.com', payer_name: { alternate_full_name: 'Test Payer' } },
});

describe('mapStripeCharges', () => {
  it('captured legacy charges only, with the full fee', () => {
    const rows = mapStripeCharges(
      [charge(), charge({ id: 'ch_new', metadata: { reference_id: 'WBJ-X' } }), charge({ id: 'ch_hold', captured: false }), charge({ id: 'ch_failed', status: 'failed' })],
      [],
    );
    expect(rows).toEqual([
      {
        source: 'stripe',
        externalId: 'ch_a',
        chargedAt: new Date('2026-07-01T00:00:00Z'),
        refundedAt: null,
        currency: 'USD',
        gross: '100.00',
        refundedAmount: '0.00',
        fee: '7.70',
        feeReturned: '0.00',
        customerName: 'Test Payer',
        customerEmail: 'payer@example.com',
      },
    ]);
  });

  it('adds up the application-fee refunds of a charge and takes the last refund that went through', () => {
    const refunds = {
      data: [
        { created: at('2026-07-05T00:00:00Z'), status: 'succeeded' },
        { created: at('2026-07-03T00:00:00Z'), status: 'succeeded' },
        { created: at('2026-07-09T00:00:00Z'), status: 'failed' },
      ],
    };
    const [row] = mapStripeCharges(
      [charge({ amount_refunded: 10000, refunds })],
      [
        { amount: 150, currency: 'usd', description: 'Application fee refund for ch_a' },
        { amount: 150, currency: 'usd', description: 'Application fee refund for ch_a (order)' },
        { amount: 999, currency: 'usd', description: 'Application fee refund for ch_ab' },
        { amount: 999, currency: 'usd', description: 'Something else' },
      ],
    );
    expect(row).toMatchObject({ refundedAmount: '100.00', feeReturned: '3.00', refundedAt: new Date('2026-07-05T00:00:00Z') });
  });

  it('whole-unit currencies are not divided by 100; a fee in another currency is unknown', () => {
    const [row] = mapStripeCharges([charge({ currency: 'krw', amount: 150000, amount_captured: 150000 })], []);
    expect(row).toMatchObject({ currency: 'KRW', gross: '150000.00', fee: null });
  });
});

describe('mapPayPalTransactions', () => {
  it('payments with linked refunds; no fee comes back; money sent by hand is only listed', () => {
    const { charges, sentBack } = mapPayPalTransactions([
      tx('PAY1', 'T0006', '100.00', { fee_amount: { currency_code: 'USD', value: '-4.70' } }),
      tx('PAY1', 'T0006', '100.00', { fee_amount: { currency_code: 'USD', value: '-4.70' } }), // seen in two windows
      tx('REF1', 'T1107', '-60.00', { paypal_reference_id: 'PAY1', transaction_initiation_date: '2026-01-12T00:00:00+0000' }),
      tx('REF2', 'T1107', '-40.00', { paypal_reference_id: 'PAY1', transaction_initiation_date: '2026-01-11T00:00:00+0000' }),
      tx('PAY2', 'T0011', '200.00'),
      tx('PAY3', 'T0006', '50.00', { transaction_status: 'P' }),
      tx('OUT1', 'T0011', '-200.00', { transaction_initiation_date: '2026-01-20T00:00:00+0000' }),
      tx('OTHER', 'T0400', '-500.00'),
    ]);
    expect(charges).toHaveLength(2);
    expect(charges[0]).toMatchObject({ externalId: 'PAY1', gross: '100.00', refundedAmount: '100.00', fee: '4.70', feeReturned: '0.00', refundedAt: new Date('2026-01-12T00:00:00Z') });
    expect(charges[1]).toMatchObject({ externalId: 'PAY2', refundedAmount: '0.00', refundedAt: null, fee: null });
    expect(sentBack).toEqual([{ externalId: 'OUT1', sentAt: '2026-01-20T00:00:00.000Z', currency: 'USD', amount: '200.00', possiblePayments: ['PAY2'] }]);
    expect(JSON.stringify(sentBack)).not.toMatch(/payer/i);
  });
});

describe('matchCharge', () => {
  const res = (code: string, over: Partial<MatchReservation> = {}): MatchReservation => ({
    id: code,
    reservationCode: code,
    branchId: 'b',
    guestName: `Guest ${code}`,
    guestEmail: `${code}@example.com`,
    memo: '',
    deposit: '100.00',
    requestedAt: new Date('2025-01-01T00:00:00Z'),
    ...over,
  });
  const paid = { chargedAt: new Date('2026-07-01T00:00:00Z'), currency: 'USD', gross: '100.00', customerName: 'Test Payer', customerEmail: 'Payer@Example.com' };
  const match = (list: MatchReservation[], c = paid) => {
    const m = matchCharge(c, list);
    return { code: m.match?.reservation.reservationCode, method: m.match?.method, candidates: m.candidates };
  };

  it('email, then name, then the payer name in the memo', () => {
    const byEmail = res('E', { guestEmail: 'payer@example.com' });
    const byName = res('N', { guestName: 'TEST  payer' });
    const byMemo = res('M', { memo: 'paid by (Test Payer) 7/1' });
    expect(match([byMemo, byName, byEmail])).toMatchObject({ code: 'E', method: 'email' });
    expect(match([byMemo, byName])).toMatchObject({ code: 'N', method: 'name' });
    expect(match([byMemo])).toMatchObject({ code: 'M', method: 'memo_name' });
    expect(match([res('M', { memo: 'contest payers' })]).code).toBeUndefined();
    expect(match([res('M', { memo: 'Kim paid' })], { ...paid, customerName: 'Kim' }).code).toBeUndefined();
  });

  it('a different amount, currency, or two equal reservations are only candidates', () => {
    const same = { guestEmail: 'payer@example.com' };
    expect(match([res('E', { ...same, deposit: '400.00' })])).toEqual({ code: undefined, method: undefined, candidates: [{ reservationCode: 'E', reason: 'email, amount differs' }] });
    expect(match([res('E', same)], { ...paid, currency: 'JPY' }).code).toBeUndefined();
    const two = match([res('E1', same), res('E2', same), res('N', { guestName: 'Test Payer' })]);
    expect(two.code).toBeUndefined();
    expect(two.candidates.map((c) => c.reservationCode)).toEqual(['E1', 'E2']);
    expect(match([res('D', { requestedAt: new Date('2026-06-30T00:00:00Z') })]).candidates).toEqual([{ reservationCode: 'D', reason: 'date and amount only' }]);
  });
});

describe('Eximbay file', () => {
  const entry = { externalId: 'EX1', chargedAt: '2025-12-15T10:00:00+09:00', refundedAt: '2026-01-20', currency: 'USD', gross: 100, refundedAmount: 100, fee: 4.95, feeReturned: 4.95, branchPaid: false };

  it('maps to a charge, with the reservation and note as a decision', () => {
    const { charges, confirm } = mapEximbayCharges(eximbaySchema.parse([{ ...entry, customerName: 'Test Payer', reservationCode: 'WBJ-X', note: 'n' }, { ...entry, externalId: 'EX2', fee: null, feeReturned: 0 }]));
    expect(charges[0]).toEqual({
      source: 'eximbay', externalId: 'EX1', chargedAt: new Date('2025-12-15T01:00:00Z'), refundedAt: new Date('2026-01-20T00:00:00Z'), currency: 'USD',
      gross: '100.00', refundedAmount: '100.00', fee: '4.95', feeReturned: '4.95', customerName: 'Test Payer', customerEmail: null, branchPaid: false,
    });
    expect(charges[1]).toMatchObject({ fee: null, customerName: null });
    expect(confirm).toEqual({ EX1: { reservationCode: 'WBJ-X', note: 'n' } });
  });

  it('--confirm is merged into the file entry instead of replacing it', () => {
    const { confirm } = mapEximbayCharges(eximbaySchema.parse([{ ...entry, reservationCode: 'WBJ-X', feeBearer: 'BRANCH' }]));
    expect(mergeConfirm(confirm, { EX1: { feeBearer: 'HQ' }, ch_a: { feeBearer: 'HQ' } })).toEqual({ EX1: { reservationCode: 'WBJ-X', feeBearer: 'HQ' }, ch_a: { feeBearer: 'HQ' } });
    expect(mergeConfirm(confirm, { EX1: { branch: 'jongno' } })).toEqual({ EX1: { branch: 'jongno', feeBearer: 'BRANCH' } });
  });

  it('rejects impossible amounts, duplicates and unknown fields', () => {
    for (const bad of [[{ ...entry, refundedAmount: 101 }], [{ ...entry, fee: 101 }], [{ ...entry, fee: 4 }], [{ ...entry, fee: null }], [entry, entry], [{ ...entry, chargedAt: '12/15' }], [{ ...entry, name: 'x' }]]) {
      expect(eximbaySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('provider reads', () => {
  it('PayPal windows are contiguous, at most 31 days, inside 3 years', () => {
    const w = payPalWindows(new Date('2028-01-15T00:00:00Z'));
    expect(Date.parse(w[0]!.start)).toBeGreaterThan(Date.parse('2025-01-15T00:00:00Z'));
    w.forEach(({ start, end }, i) => {
      expect(Date.parse(end) - Date.parse(start)).toBeLessThanOrEqual(31 * 86_400_000);
      if (i) expect(Date.parse(start) - Date.parse(w[i - 1]!.end)).toBe(1000);
    });
    expect(w.at(-1)!.end).toBe('2028-01-15T00:00:00.000Z');
  });

  it('follow every page', async () => {
    const pages: string[] = [];
    const stripe = {
      get: async <T>(path: string, params: Record<string, unknown> = {}) => {
        pages.push(`${path}:${params.starting_after ?? ''}`);
        if (path === '/v1/balance_transactions') return { data: [{ id: 'txn_1', amount: 300, currency: 'usd', description: 'Application fee refund for ch_b' }], has_more: false } as T;
        return (params.starting_after ? { data: [charge({ id: 'ch_b' })], has_more: false } : { data: [charge()], has_more: true }) as T;
      },
    };
    expect((await fetchStripeCharges(stripe)).map((c) => [c.externalId, c.feeReturned])).toEqual([['ch_a', '0.00'], ['ch_b', '3.00']]);
    expect(pages).toEqual(['/v1/charges:', '/v1/charges:ch_a', '/v1/balance_transactions:']);

    const urls: string[] = [];
    const paypal = {
      get: async <T>(path: string) => {
        urls.push(path);
        return { transaction_details: [tx(`T${urls.length}`, 'T0006', '1.00')], total_pages: 2 } as T;
      },
    };
    const rows = await fetchPayPalTransactions(paypal, new Date('2024-01-10T00:00:00Z'));
    expect(rows).toHaveLength(2);
    expect(urls.map((u) => new URLSearchParams(u.split('?')[1]).get('page'))).toEqual(['1', '2']);
  });

  it('confirm file: one decision per charge, a reason for an exclusion', () => {
    expect(confirmSchema.safeParse({ ch_a: { branch: 'jongno', manualRefund: { amount: 98.27, refundedAt: '2025-10-31' } } }).success).toBe(true);
    for (const good of [{ feeBearer: 'HQ' }, { exclude: true, note: 'n', feeBearer: 'HQ' }]) expect(confirmSchema.safeParse({ ch_a: good }).success).toBe(true);
    for (const bad of [{ feeBearer: 'X' }, { exclude: true }, { branch: 'a', reservationCode: 'b' }, {}, { manualRefund: { amount: 1, refundedAt: '2025-02-31' } }, { brnch: 'a' }]) {
      expect(confirmSchema.safeParse({ ch_a: bad }).success).toBe(false);
    }
  });
});
