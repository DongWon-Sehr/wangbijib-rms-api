import { createHmac, randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activityLogs, branches, legacyReservationPayments, reservationPayments, reservations, webhookEvents } from '../../infra/db/schema/index.js';
import { eximbaySchema, importLegacyCharges, mapEximbayCharges, mergeConfirm, type ProviderCharge } from '../../scripts/import-legacy-charges.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';
import { settle } from './settlements.js';
import { fillMissingStripeFeesJob } from '../payments/jobs.js';
import { anonymizeOldPiiJob, MASKED, MASKED_EMAIL } from '../system/jobs.js';

const WHSEC = 'whsec_settlement';

describe('settlements and legacy charges (PostgreSQL integration)', () => {
  let h: Harness;
  let A: string;
  let B: string;
  let admin: string;
  let manager: string;
  let seq = 0;

  beforeAll(async () => {
    h = await startHarness({ env: { STRIPE_WEBHOOK_SECRET: WHSEC } });
    const list = await h.db.select().from(branches).orderBy(asc(branches.displayOrder));
    [A, B] = [list[0]!.id, list[1]!.id];
    admin = await createAdmin(h, 'ADMIN');
    manager = await createAdmin(h, 'MANAGER', [A]);
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    await h.db.delete(legacyReservationPayments);
    await h.db.delete(reservationPayments);
    await h.db.delete(reservations);
  });

  async function reservation(branchId: string, over: Partial<typeof reservations.$inferInsert> = {}) {
    seq += 1;
    const [r] = await h.db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-ST${String(seq).padStart(4, '0')}`,
        branchId,
        reservedDate: '2026-12-20',
        slotTime: '18:00',
        reservedAt: new Date('2026-12-20T09:00:00Z'),
        pax: 10,
        guestName: `Guest No${seq}`,
        guestEmail: `st${seq}@example.com`,
        guestPhone: `+1415555${String(3000 + seq)}`,
        status: 'CONFIRMED',
        ...over,
      })
      .returning();
    return r!;
  }
  const payment = async (reservationId: string, over: Partial<typeof reservationPayments.$inferInsert> = {}) =>
    (
      await h.db
        .insert(reservationPayments)
        .values({ reservationId, provider: 'stripe', authorizedAmount: '100', capturedAmount: '100', capturedAt: new Date('2026-12-10T00:00:00Z'), status: 'CAPTURED', ...over })
        .returning()
    )[0]!;
  const charge = async (over: Partial<typeof legacyReservationPayments.$inferInsert> = {}) =>
    (
      await h.db
        .insert(legacyReservationPayments)
        .values({ source: 'stripe', externalId: `ch_${randomUUID()}`, chargedAt: new Date('2026-12-05T00:00:00Z'), currency: 'USD', gross: '100', fee: '7.70', customerName: 'Secret Payer', customerEmail: 'secret@example.com', ...over })
        .returning()
    )[0]!;
  const get = async (userId: string, query = 'from=2026-12-01&to=2026-12-31') =>
    h.app.inject({ method: 'GET', url: `/api/v1/admin/settlements?${query}`, headers: { cookie: await sessionCookie(h, userId) } });
  const patch = async (id: string, payload: object, userId = admin) =>
    h.app.inject({ method: 'PATCH', url: `/api/v1/admin/settlements/charges/${id}`, headers: { cookie: await sessionCookie(h, userId), origin: CONSOLE_ORIGIN }, payload });
  const stored = async (id: string) => (await h.db.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.id, id)))[0]!;

  it('totals: one entry per currency, legacy and new together; what each side owes is not offset; unknown fees are only counted', async () => {
    await charge({ branchId: A, refundedAmount: '100', refundedAt: new Date('2026-12-06T00:00:00Z'), feeReturned: '3' });
    await charge({ branchId: A, refundedAmount: '100', fee: null });
    await charge({ branchId: A, refundedAmount: '60', manualRefundAmount: '40', manualRefundedAt: new Date('2026-12-08T00:00:00Z'), feeReturned: '3', feeBearer: 'HQ' });
    await charge({ branchId: A, currency: 'JPY', gross: '10000', fee: '400' });
    await charge({ branchId: A, excluded: true });
    const r = await reservation(A);
    await payment(r.id, { capturedAmount: '200', providerFee: '9.10', netAmount: '190.90', captureReason: 'NO_SHOW' });
    await payment(r.id, { provider: 'legacy_squarespace' });
    await payment(r.id, { status: 'CAPTURE_DECLINED' });
    await payment(r.id, { status: 'VOIDED', capturedAmount: null, capturedAt: null });

    const res = await get(admin);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json().data;
    expect(d.period).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    // Not offset: 190.9 for the branch, 4.7 owed by it (the HQ-borne fee costs it nothing, the unknown one is only counted).
    expect(d.branches.find((b: { branchId: string }) => b.branchId === A).totals).toEqual([
      { currency: 'JPY', count: 1, captured: 10000, refunded: 0, fee: 400, hqFee: 0, payToBranch: 9600, dueFromBranch: 0, feeUnknownCount: 0 },
      { currency: 'USD', count: 4, captured: 500, refunded: 300, fee: 13.8, hqFee: 4.7, payToBranch: 190.9, dueFromBranch: 4.7, feeUnknownCount: 1 },
    ]);
    expect(d.rows).toHaveLength(6); // the excluded one is listed, not counted
    expect(d.rows[0]).toMatchObject({ kind: 'NEW', source: 'stripe', reservationCode: r.reservationCode, captureReason: 'NO_SHOW', payToBranch: 190.9, dueFromBranch: 0, branchPaid: false, chargeId: null, mapping: null, customerName: null });
    expect(d.rows.find((x: { fee: number | null }) => x.fee === null)).toMatchObject({ payToBranch: null, dueFromBranch: null, mapping: 'MANUAL' });
  });

  it('period is the visit date: reservation, then typed-in date, then KST payment date; newest first', async () => {
    const jan = await reservation(A, { reservedDate: '2027-01-01' });
    const dec = await reservation(A, { reservedDate: '2026-12-31', status: 'NO_SHOW' });
    const linked = await charge({ branchId: A, reservationId: jan.id, visitDate: '2026-12-01', chargedAt: new Date('2026-12-05T00:00:00Z') });
    const typed = await charge({ branchId: A, visitDate: '2027-01-31', chargedAt: new Date('2026-12-06T00:00:00Z') });
    const none = await charge({ branchId: A, chargedAt: new Date('2026-12-31T15:00:00Z') }); // 2027-01-01 00:00 KST
    const feb = await charge({ branchId: A, visitDate: '2027-02-01' });
    // A no-show captured on New Year's Day belongs to the December visit.
    await payment(dec.id, { capturedAt: new Date('2027-01-01T03:00:00Z'), providerFee: '4.70', netAmount: '95.30', captureReason: 'NO_SHOW' });
    const month = async (q: string) =>
      (await get(admin, q)).json().data.rows.map((r: { chargeId: string | null; reservationCode: string; settlementDate: string }) => [r.chargeId ?? r.reservationCode, r.settlementDate]);
    expect(await month('from=2027-01-01&to=2027-01-31')).toEqual([[typed.id, '2027-01-31'], [none.id, '2027-01-01'], [linked.id, '2027-01-01']]);
    expect(await month('from=2026-12-01&to=2026-12-31')).toEqual([[dec.reservationCode, '2026-12-31']]);
    expect(await month('from=2027-02-01&to=2027-02-28')).toEqual([[feb.id, '2027-02-01']]);
  });

  it('without a visit date the KST payment date counts; a range may span years, ranges over 3660 days and bad dates are 400', async () => {
    await charge({ branchId: A, chargedAt: new Date('2026-12-09T15:00:00Z') }); // 12-10 00:00 KST
    await charge({ branchId: A, chargedAt: new Date('2026-12-09T14:59:59Z') });
    expect((await get(admin, 'from=2026-12-10&to=2026-12-10')).json().data.rows).toHaveLength(1);
    expect((await get(admin, 'from=2025-01-01&to=2026-12-31')).json().data.rows).toHaveLength(2);
    for (const q of ['from=2016-01-01&to=2026-12-31', 'from=2026-12-31&to=2026-12-01', 'from=2026-02-31&to=2026-03-01', 'from=2026-12-01']) {
      const res = await get(admin, q);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('MANAGER sees own branches without provider, payer, excluded or unassigned rows; ADMIN sees 지점 미지정 only unfiltered', async () => {
    await charge({ branchId: A, note: 'private note', manualRefundAmount: '1', manualRefundedAt: new Date() });
    await charge({ branchId: A, excluded: true });
    await charge({ branchId: B });
    await charge();
    const res = await get(manager);
    const d = res.json().data;
    expect(d.branches.map((b: { branchId: string }) => b.branchId)).toEqual([A]);
    expect(d.rows).toHaveLength(1);
    expect(d.rows[0]).toMatchObject({ source: null, customerName: null, customerEmail: null, note: null, manualRefund: null, refunded: 1 });
    expect(res.body).not.toMatch(/secret|private note/i);

    const all = (await get(admin)).json().data;
    expect(all.rows).toHaveLength(4);
    expect(all.branches.at(-1)).toMatchObject({ branchId: null, branchNameKo: '지점 미지정', totals: [{ count: 1 }] });
    expect(all.rows.find((x: { mapping: string }) => x.mapping === 'UNMAPPED')).toMatchObject({ customerName: 'Secret Payer', source: 'stripe' });
    expect((await get(admin, `from=2026-12-01&to=2026-12-31&branchIds=${A}`)).json().data.rows).toHaveLength(2);
  });

  it('PATCH: the four states, audit without customer data, 403 for a MANAGER', async () => {
    const c = await charge();
    const r = await reservation(B);
    expect((await patch(c.id, { mapping: 'LINKED', reservationId: r.id }, manager)).statusCode).toBe(403);

    const linked = await patch(c.id, { mapping: 'LINKED', reservationId: r.id, note: 'checked' });
    expect(linked.statusCode, linked.body).toBe(200);
    expect(linked.json().data).toMatchObject({ chargeId: c.id, mapping: 'LINKED', branchId: B, reservationCode: r.reservationCode, reservedDate: '2026-12-20', note: 'checked', payToBranch: 92.3, dueFromBranch: 0 });

    const manual = await patch(c.id, {
      mapping: 'MANUAL', branchId: A, customerName: 'New Name', visitDate: '2025-11-01', pax: 12, feeBearer: 'HQ', manualRefund: { amount: 100, refundedAt: '2025-10-31' },
    });
    expect(manual.json().data).toMatchObject({
      mapping: 'MANUAL', branchId: A, reservationId: null, reservationCode: null, reservedDate: '2025-11-01', pax: 12, customerName: 'New Name',
      feeBearer: 'HQ', refunded: 100, payToBranch: 0, dueFromBranch: 0, note: 'checked', manualRefund: { amount: 100, refundedAt: '2025-10-31' }, refundedAt: '2025-10-30T15:00:00.000Z',
    });

    expect((await patch(c.id, { mapping: 'EXCLUDED' })).statusCode).toBe(400); // note required
    expect((await patch(c.id, { mapping: 'EXCLUDED', note: 'test payment' })).json().data).toMatchObject({ mapping: 'EXCLUDED', branchId: null, feeBearer: 'HQ', refunded: 100 });
    expect((await patch(c.id, { mapping: 'UNMAPPED', manualRefund: null })).json().data).toMatchObject({ mapping: 'UNMAPPED', reservedDate: null, pax: null, manualRefund: null, refunded: 0 });

    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, c.id));
    expect(logs).toHaveLength(4);
    expect(logs.every((l) => l.action === 'SETTLEMENT_CHARGE_MAPPED')).toBe(true);
    expect(JSON.stringify(logs)).not.toMatch(/secret|new name|test payment/i);
  });

  it('settle: who owes whom, per charge', () => {
    const base = { source: 'stripe', refundPending: false, captured: 10000, refunded: 0, fee: 770, feeReturned: 0, feeBearer: 'BRANCH' as const, branchPaid: false };
    const owes = (over: object) => {
      const { payToBranch, dueFromBranch } = settle({ ...base, ...over });
      return [payToBranch, dueFromBranch];
    };
    expect(owes({})).toEqual([9230, 0]);
    expect(owes({ refunded: 5000, feeReturned: 150 })).toEqual([4380, 0]);
    expect(owes({ refunded: 10000, feeReturned: 300 })).toEqual([0, 470]);
    expect(owes({ refunded: 10000, fee: 495, feeReturned: 495 })).toEqual([0, 0]);
    expect(owes({ branchPaid: true })).toEqual([0, 770]);
    expect(owes({ branchPaid: true, feeBearer: 'HQ' })).toEqual([0, 0]);
    // Already paid to the branch, then refunded: the refund comes back, all of it or a part.
    expect(owes({ branchPaid: true, refunded: 10000, feeReturned: 770 })).toEqual([0, 10000]);
    expect(owes({ branchPaid: true, refunded: 4000 })).toEqual([0, 4770]);
    expect(owes({ branchPaid: true, refunded: 10000, feeBearer: 'HQ' })).toEqual([0, 10000]);
    expect(owes({ feeBearer: 'HQ', fee: null })).toEqual([10000, 0]);
    expect(owes({ fee: null })).toEqual([null, null]);
    expect(owes({ fee: null, branchPaid: true })).toEqual([null, null]);

    const pending = (over: object = {}) => settle({ ...base, refundPending: true, ...over });
    expect(pending()).toEqual({ finalFee: 470, payToBranch: 0, dueFromBranch: 470 });
    expect(pending({ refunded: 4000, feeReturned: 120 })).toEqual({ finalFee: 470, payToBranch: 0, dueFromBranch: 470 });
    expect(pending({ fee: 200 })).toEqual({ finalFee: 0, payToBranch: 0, dueFromBranch: 0 });
    expect(pending({ source: 'paypal', fee: 470 })).toEqual({ finalFee: 470, payToBranch: 0, dueFromBranch: 470 });
    expect(pending({ feeBearer: 'HQ' })).toEqual({ finalFee: 470, payToBranch: 0, dueFromBranch: 0 });
    expect(pending({ fee: null })).toEqual({ finalFee: null, payToBranch: null, dueFromBranch: null });
    // Fully refunded: the real returned fee counts, whatever the estimate was.
    expect(pending({ refunded: 10000, feeReturned: 200 })).toEqual({ finalFee: 570, payToBranch: 0, dueFromBranch: 570 });
  });

  it('PATCH: branchPaid on any charge, fee only for Eximbay and within the charge; both audited and kept when omitted', async () => {
    const c = await charge({ source: 'eximbay', branchId: A, fee: null });
    const save = (id: string, over: object) => patch(id, { mapping: 'MANUAL', branchId: A, ...over });
    expect((await save(c.id, { fee: 4.95, branchPaid: true })).json().data).toMatchObject({ source: 'eximbay', fee: 4.95, branchPaid: true, payToBranch: 0, dueFromBranch: 4.95 });
    expect((await save(c.id, {})).json().data).toMatchObject({ fee: 4.95, branchPaid: true });
    const [log] = (await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, c.id))).filter((l) => JSON.stringify(l.changesJson).includes('"fee":null'));
    expect(log!.changesJson).toMatchObject({ before: { fee: null, branchPaid: false }, after: { fee: '4.95', branchPaid: true } });
    for (const fee of [-1, 100.01, 1.001]) expect((await save(c.id, { fee })).statusCode, String(fee)).toBe(400);
    expect((await save(c.id, { fee: null })).json().data).toMatchObject({ fee: null, payToBranch: null, dueFromBranch: null });

    const refunded = await charge({ source: 'eximbay', branchId: A, fee: '4.95', feeReturned: '4.95', refundedAmount: '100' });
    expect((await save(refunded.id, { fee: 1 })).statusCode).toBe(400);
    const stripe = await charge({ branchId: A });
    const refused = await save(stripe.id, { fee: 1 });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('VALIDATION_ERROR');
    expect((await save(stripe.id, { branchPaid: true })).json().data).toMatchObject({ payToBranch: 0, dueFromBranch: 7.7 });
  });

  it('refundPending: expected amounts until the refund, real ones after it; the importer keeps the flag; excluded rows owe nothing', async () => {
    const c = await charge({ branchId: A, externalId: 'ch_pending' });
    const hq = await charge({ branchId: A, feeBearer: 'HQ', refundPending: true });
    const out = await charge({ excluded: true, fee: null });
    const save = (over: object) => patch(c.id, { mapping: 'MANUAL', branchId: A, ...over });
    const total = async () => (await get(admin)).json().data.branches.find((b: { branchId: string }) => b.branchId === A).totals[0];

    const saved = await save({ refundPending: true });
    expect(saved.json().data).toMatchObject({ refundPending: true, captured: 100, refunded: 0, fee: 7.7, feeReturned: 0, payToBranch: 0, dueFromBranch: 4.7 });
    expect(saved.json().data).toMatchObject({ finalFee: 4.7 });
    const finalFee = async (id: string) => (await get(admin)).json().data.rows.find((x: { chargeId: string }) => x.chargeId === id).finalFee;
    expect([await finalFee(hq.id), await finalFee(out.id)]).toEqual([4.7, 0]);
    expect(await total()).toEqual({ currency: 'USD', count: 2, captured: 200, refunded: 0, fee: 4.7, hqFee: 4.7, payToBranch: 0, dueFromBranch: 4.7, feeUnknownCount: 0 });
    // The estimate must not depend on the provider being visible.
    expect((await get(manager)).json().data.rows.find((x: { chargeId: string }) => x.chargeId === c.id)).toMatchObject({ source: null, dueFromBranch: 4.7 });
    expect((await get(admin)).json().data.rows.find((x: { chargeId: string }) => x.chargeId === out.id)).toMatchObject({ mapping: 'EXCLUDED', payToBranch: 0, dueFromBranch: 0 });
    const [log] = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, c.id));
    expect(log!.changesJson).toMatchObject({ before: { refundPending: false }, after: { refundPending: true } });

    expect((await save({ branchPaid: true })).statusCode).toBe(400);
    expect((await save({ refundPending: true, branchPaid: true })).statusCode).toBe(400);
    expect((await save({ refundPending: false, branchPaid: true })).statusCode).toBe(200);
    expect((await save({ refundPending: true })).statusCode).toBe(400); // still paid to the branch
    expect((await save({ refundPending: true, branchPaid: false })).statusCode).toBe(200);

    const refunded: ProviderCharge = {
      source: 'stripe', externalId: 'ch_pending', chargedAt: c.chargedAt, refundedAt: new Date('2026-12-30T00:00:00Z'), currency: 'USD', gross: '100.00',
      refundedAmount: '100.00', fee: '7.70', feeReturned: '2.90', customerName: null, customerEmail: null,
    };
    await importLegacyCharges(h.db, { charges: [refunded], sentBack: [] }, {}, true);
    expect((await stored(c.id)).refundPending).toBe(true);
    expect((await get(admin)).json().data.rows.find((x: { chargeId: string }) => x.chargeId === c.id)).toMatchObject({ refundPending: false, refunded: 100, feeReturned: 2.9, payToBranch: 0, dueFromBranch: 4.8 });
    expect((await save({ refundPending: true })).statusCode).toBe(400);
    expect((await patch(hq.id, { mapping: 'MANUAL', branchId: A, refundPending: true, manualRefund: { amount: 100, refundedAt: '2026-12-30' } })).statusCode).toBe(400);
  });

  it('PATCH: unknown ids are 404, refunds over the charge and bad dates 400', async () => {
    const c = await charge({ refundedAmount: '60' });
    const hold = await reservation(A, { status: 'PENDING_PAYMENT', pendingExpiresAt: new Date('2027-01-01T00:00:00Z') });
    expect((await patch(randomUUID(), { mapping: 'UNMAPPED' })).statusCode).toBe(404);
    expect((await patch(c.id, { mapping: 'LINKED', reservationId: randomUUID() })).statusCode).toBe(404);
    expect((await patch(c.id, { mapping: 'LINKED', reservationId: hold.id })).statusCode).toBe(404);
    expect((await patch(c.id, { mapping: 'MANUAL', branchId: randomUUID() })).statusCode).toBe(404);
    expect((await patch(c.id, { mapping: 'MANUAL' })).statusCode).toBe(400);
    expect((await patch(c.id, { mapping: 'MANUAL', branchId: A, visitDate: '2026-02-31' })).statusCode).toBe(400);
    const over = await patch(c.id, { mapping: 'UNMAPPED', manualRefund: { amount: 40.01, refundedAt: '2026-12-10' } });
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe('VALIDATION_ERROR');
    expect((await patch(c.id, { mapping: 'UNMAPPED', manualRefund: { amount: 40, refundedAt: '2026-12-10' } })).statusCode).toBe(200);
  });

  describe('importer', () => {
    const paid = (externalId: string, over: Partial<ProviderCharge> = {}): ProviderCharge => ({
      source: 'stripe', externalId, chargedAt: new Date('2026-07-01T00:00:00Z'), refundedAt: null, currency: 'USD', gross: '100.00', refundedAmount: '0.00',
      fee: '7.70', feeReturned: '0.00', customerName: 'Someone Else', customerEmail: 'nobody@example.com', ...over,
    });
    const run = (charges: ProviderCharge[], opts: { apply?: boolean; confirm?: Parameters<typeof importLegacyCharges>[2] } = {}) =>
      importLegacyCharges(h.db, { charges, sentBack: [] }, opts.confirm ?? {}, opts.apply ?? true);
    const byExternal = async (id: string) => (await h.db.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.externalId, id)))[0];
    const legacyReservation = async (deposit = '100') => {
      const r = await reservation(A);
      await payment(r.id, { provider: 'legacy_squarespace', authorizedAmount: deposit, capturedAmount: null, capturedAt: null, status: 'VOIDED' });
      return r;
    };

    it('dry run writes nothing; apply links several payments of one reservation; a re-run changes nothing; no names or emails in the report', async () => {
      const r = await legacyReservation();
      const captured = await payment(r.id, { provider: 'paypal', captureId: `CAP-${seq}` });
      const list = [paid('ch_1', { customerEmail: r.guestEmail }), paid('ch_2', { customerEmail: r.guestEmail }), paid('ch_3'), paid(captured.captureId!)];
      expect(await run(list, { apply: false })).toMatchObject({ mode: 'dry-run', inserted: 3, newSystemSkipped: 1 });
      expect(await h.db.select().from(legacyReservationPayments)).toHaveLength(0);

      const report = await run(list);
      expect(report).toMatchObject({
        inserted: 3,
        linked: [{ externalId: 'ch_1', reservationCode: r.reservationCode, method: 'email' }, { externalId: 'ch_2' }],
        unmapped: [{ externalId: 'ch_3' }],
        totals: { 'stripe USD': { count: 3, gross: '300.00', fee: '23.10' } },
      });
      expect(JSON.stringify(report)).not.toMatch(/@|Someone|Guest/);
      expect(await byExternal('ch_1')).toMatchObject({ reservationId: r.id, branchId: A, matchMethod: 'email' });
      expect(await run(list)).toMatchObject({ inserted: 0, updated: 0, unchanged: 3 });
    });

    it('a charge whose reservation moved to another branch links to the last one, also by confirmed code', async () => {
      const [first, second, last] = [await legacyReservation(), await reservation(B), await reservation(A)];
      const move = (from: string, to: string) => h.db.update(reservations).set({ status: 'CANCELLED', cancelReason: 'BRANCH_TRANSFER', transferredToReservationId: to }).where(eq(reservations.id, from));
      await move(first.id, second.id);
      const list = [paid('ch_1', { customerEmail: first.guestEmail })];
      expect((await run(list)).linked).toMatchObject([{ reservationCode: second.reservationCode }]);
      expect(await byExternal('ch_1')).toMatchObject({ reservationId: second.id, branchId: B });
      await move(second.id, last.id);
      await run([...list, paid('ch_2')], { confirm: { ch_2: { reservationCode: first.reservationCode } } });
      expect(await byExternal('ch_2')).toMatchObject({ reservationId: last.id, branchId: A });
    });

    it('same email but another amount stays unmapped, with the reservation as a candidate', async () => {
      const r = await legacyReservation('400');
      const report = await run([paid('ch_big', { gross: '1800.00', customerEmail: r.guestEmail })]);
      expect(report.unmapped).toMatchObject([{ externalId: 'ch_big', candidates: [{ reservationCode: r.reservationCode, reason: 'email, amount differs' }] }]);
      expect(await byExternal('ch_big')).toMatchObject({ reservationId: null, branchId: null, matchMethod: null });
    });

    it('a re-run refreshes money but keeps every human decision, an unlink included', async () => {
      const r = await legacyReservation();
      const list = [paid('ch_1', { customerEmail: r.guestEmail }), paid('ch_2')];
      await run(list);
      await patch((await byExternal('ch_1'))!.id, { mapping: 'UNMAPPED' });
      await patch((await byExternal('ch_2'))!.id, { mapping: 'MANUAL', branchId: B, customerName: 'Fixed Name', feeBearer: 'HQ', note: 'n', manualRefund: { amount: 30, refundedAt: '2026-07-03' } });

      const refund = { refundedAmount: '100.00', refundedAt: new Date('2026-07-05T00:00:00Z'), feeReturned: '3.00', fee: null };
      const report = await run(
        list.map((c) => ({ ...c, ...refund })),
        { confirm: { ch_2: { branch: 'jongno', manualRefund: { amount: 0, refundedAt: '2026-07-04' } } } as never },
      );
      expect(report).toMatchObject({ updated: 2, linked: [], refundsExceedCharge: ['ch_2'] });
      expect(await byExternal('ch_1')).toMatchObject({ reservationId: null, matchMethod: 'manual', refundedAmount: '100.00', fee: '7.70', feeReturned: '3.00' });
      expect(await byExternal('ch_2')).toMatchObject({ branchId: B, customerName: 'Fixed Name', feeBearer: 'HQ', note: 'n', manualRefundAmount: '30.00', refundedAmount: '100.00' });
    });

    it('confirm file: links, sets a branch with a hand-made refund, excludes; a bad entry writes nothing', async () => {
      const r = await reservation(B);
      const list = [paid('ch_1'), paid('PP1', { source: 'paypal' }), paid('ch_3')];
      await expect(run(list, { confirm: { ch_1: { reservationCode: 'WBJ-NOPE' }, ch_x: { branch: 'jongno' } } })).rejects.toThrow(/WBJ-NOPE not found[\s\S]*ch_x: no such/);
      await expect(run(list, { confirm: { PP1: { branch: 'jongno', manualRefund: { amount: 101.73, refundedAt: '2025-10-31' } } } })).rejects.toThrow(/exceed/);
      expect(await h.db.select().from(legacyReservationPayments)).toHaveLength(0);

      const confirm = {
        ch_1: { reservationCode: r.reservationCode },
        PP1: { branch: 'jongno', manualRefund: { amount: 100, refundedAt: '2025-10-31' } },
        ch_3: { exclude: true as const, note: 'test' },
      };
      expect(await run(list, { confirm })).toMatchObject({ inserted: 3, unmapped: [] });
      expect(await byExternal('ch_1')).toMatchObject({ reservationId: r.id, branchId: B, matchMethod: 'manual' });
      expect(await byExternal('PP1')).toMatchObject({ matchMethod: 'manual', manualRefundAmount: '100.00', refundedAmount: '0.00' });
      expect(await byExternal('ch_3')).toMatchObject({ excluded: true, note: 'test' });
      expect(await run(list, { confirm })).toMatchObject({ unchanged: 3 });
    });
  });

  it('import feeBearer: HQ for PayPal and Eximbay, the branch for Stripe, else from either file, also on a charge loaded before, never over a choice made on the screen', async () => {
    const entry = { externalId: 'EX1', chargedAt: '2026-01-19', refundedAt: null, currency: 'USD', gross: 100, refundedAmount: 0, fee: 4.95, feeReturned: 0, branchPaid: true };
    const load = (feeBearer?: 'BRANCH' | 'HQ', confirm = {}) => {
      const file = mapEximbayCharges(eximbaySchema.parse([{ ...entry, feeBearer }]));
      return importLegacyCharges(h.db, { charges: file.charges, sentBack: [] }, mergeConfirm(file.confirm, confirm), true);
    };
    const row = async () => (await h.db.select().from(legacyReservationPayments))[0]!;
    await importLegacyCharges(h.db, { charges: ['stripe', 'paypal'].map((source) => ({ ...mapEximbayCharges(eximbaySchema.parse([{ ...entry, externalId: source }])).charges[0]!, source: source as 'stripe' | 'paypal' })), sentBack: [] }, {}, true);
    expect((await h.db.select().from(legacyReservationPayments)).map((r) => [r.source, r.feeBearer]).sort()).toEqual([['paypal', 'HQ'], ['stripe', 'BRANCH']]);
    await h.db.delete(legacyReservationPayments);

    await load('BRANCH', { EX1: { branch: 'jongno' } });
    expect(await row()).toMatchObject({ feeBearer: 'BRANCH', matchMethod: 'manual' });
    expect(await load()).toMatchObject({ updated: 1 }); // loaded before the default was set
    expect(await row()).toMatchObject({ feeBearer: 'HQ', matchMethod: 'manual' });
    expect(await load('HQ')).toMatchObject({ updated: 0, unchanged: 1 });

    await patch((await row()).id, { mapping: 'UNMAPPED', feeBearer: 'BRANCH' });
    expect(await load('HQ')).toMatchObject({ updated: 0 });
    expect(await row()).toMatchObject({ feeBearer: 'BRANCH' });

    await h.db.delete(legacyReservationPayments);
    await load('HQ');
    expect(await row()).toMatchObject({ feeBearer: 'HQ', matchMethod: null });
  });

  it('Eximbay file: idempotent, and a re-load keeps fee, branchPaid and mapping set by staff', async () => {
    const r = await reservation(A);
    const entry = { chargedAt: '2026-01-19', refundedAt: null, currency: 'USD', gross: 100, refundedAmount: 0, fee: 4.95, feeReturned: 0 };
    const load = (over: object = {}) => {
      const { charges, confirm } = mapEximbayCharges(
        eximbaySchema.parse([{ ...entry, externalId: 'EX1', branchPaid: true, reservationCode: r.reservationCode, note: 'meal', ...over }, { ...entry, externalId: 'EX2', branchPaid: false, ...over }]),
      );
      return importLegacyCharges(h.db, { charges, sentBack: [] }, confirm, true);
    };
    const row = async (id: string) => (await h.db.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.externalId, id)))[0]!;
    expect(await load()).toMatchObject({ inserted: 2, linked: [{ externalId: 'EX1', method: 'manual' }], unmapped: [{ externalId: 'EX2' }] });
    expect(await row('EX1')).toMatchObject({ source: 'eximbay', reservationId: r.id, branchId: A, fee: '4.95', branchPaid: true, note: 'meal' });
    expect(await load()).toMatchObject({ inserted: 0, updated: 0, unchanged: 2 });

    await patch((await row('EX1')).id, { mapping: 'MANUAL', branchId: B, fee: 3, branchPaid: false });
    await patch((await row('EX2')).id, { mapping: 'UNMAPPED', fee: null, branchPaid: true });
    expect(await load()).toMatchObject({ updated: 0, unchanged: 2 });
    await load({ refundedAt: '2026-02-01', refundedAmount: 100, feeReturned: 4.95 });
    expect(await row('EX1')).toMatchObject({ reservationId: null, branchId: B, fee: '3.00', feeReturned: '3.00', branchPaid: false, refundedAmount: '100.00' });
    expect(await row('EX2')).toMatchObject({ fee: null, branchPaid: true, refundedAmount: '100.00' });
  });

  it('deleting a linked reservation keeps the charge on its branch as a typed-in one', async () => {
    const r = await reservation(A);
    const c = await charge({ reservationId: r.id, branchId: A, matchMethod: 'email' });
    const res = await h.app.inject({ method: 'DELETE', url: `/api/v1/admin/reservations/${r.id}`, headers: { cookie: await sessionCookie(h, admin), origin: CONSOLE_ORIGIN } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await stored(c.id)).toMatchObject({ reservationId: null, branchId: A, matchMethod: 'manual', visitDate: '2026-12-20', pax: 10 });
  });

  it('anonymize-old-pii masks handled charges 5 years after the visit (else payment); unmapped ones wait', async () => {
    const old = new Date('2021-06-01T00:00:00Z');
    const future = await reservation(A);
    const past = await reservation(A, { reservedDate: '2021-06-10', anonymizedAt: old });
    const handled = await charge({ branchId: A, chargedAt: old });
    const nameless = await charge({ reservationId: past.id, branchId: A, chargedAt: old, customerName: null });
    const excluded = await charge({ excluded: true, chargedAt: old });
    const unmapped = await charge({ chargedAt: old });
    const fourYears = await charge({ branchId: A, chargedAt: new Date('2022-12-15T00:00:00Z') }); // reservations are masked by now
    const laterVisit = await charge({ branchId: A, chargedAt: old, visitDate: '2026-06-01' });
    const linked = await charge({ reservationId: future.id, branchId: A, chargedAt: old });
    await anonymizeOldPiiJob(h.db, h.clock);
    const masked = { customerName: MASKED, customerEmail: MASKED_EMAIL };
    expect(await stored(handled.id)).toMatchObject(masked);
    expect(await stored(excluded.id)).toMatchObject(masked);
    expect(await stored(nameless.id)).toMatchObject({ customerName: null, customerEmail: MASKED_EMAIL });
    for (const c of [unmapped, fourYears, laterVisit, linked]) expect(await stored(c.id)).toMatchObject({ customerName: 'Secret Payer' });
    const logs = async () => (await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'PII_ANONYMIZE'))).length;
    const before = await logs();
    await anonymizeOldPiiJob(h.db, h.clock);
    expect(await logs()).toBe(before);
  });

  it('a Stripe capture without a fee is filled in later; a non-USD fee stays unknown; one failure does not stop the rest', async () => {
    const r = await reservation(A);
    const mk = (id: string) => payment(r.id, { captureId: `${id}_${seq}` });
    const [later, unknown] = [await mk('ch_later'), await mk('ch_krw')];
    const known = await payment(r.id, { captureId: `ch_known_${seq}`, providerFee: '1', netAmount: '99' });
    h.payment.captureMoney.set(later.captureId!, { providerFeeUsd: 4.7, netAmountUsd: 95.3 });
    h.payment.captureMoney.set(unknown.captureId!, { providerFeeUsd: null, netAmountUsd: null });
    h.payment.failNext = new Error('provider down');
    await expect(fillMissingStripeFeesJob(h.db, h.clock, h.payment)).rejects.toThrow('provider down');
    await fillMissingStripeFeesJob(h.db, h.clock, h.payment);
    const fee = async (id: string) => (await h.db.select().from(reservationPayments).where(eq(reservationPayments.id, id)))[0];
    expect(await fee(later.id)).toMatchObject({ providerFee: '4.70', netAmount: '95.30' });
    expect(await fee(unknown.id)).toMatchObject({ providerFee: null, netAmount: null });
    expect(await fee(known.id)).toMatchObject({ providerFee: '1.00' });
  });

  it('charge.refunded: a refund made in the Stripe dashboard reaches payment and reservation; other charges are ignored; no payer data stored', async () => {
    const r = await reservation(A, { depositStatus: 'CAPTURED' });
    const p = await payment(r.id, { captureId: `ch_dash_${seq}` });
    const send = (chargeId: string) => {
      const id = `evt_${randomUUID()}`;
      const body = JSON.stringify({ id, type: 'charge.refunded', data: { object: { id: chargeId, object: 'charge', amount_refunded: 1, billing_details: { name: 'Secret Payer', email: 'secret@example.com' } } } });
      const t = Math.floor(h.clock.now().getTime() / 1000);
      const sig = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
      return h.app.inject({ method: 'POST', url: '/api/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, payload: body });
    };
    const state = async () => ({
      ...(await h.db.select({ status: reservationPayments.status, refunded: reservationPayments.refundedAmount, refundId: reservationPayments.refundId }).from(reservationPayments).where(eq(reservationPayments.id, p.id)))[0],
      deposit: (await h.db.select().from(reservations).where(eq(reservations.id, r.id)))[0]!.depositStatus,
    });
    // Released rest of a partial capture: nothing was refunded.
    h.payment.captureMoney.set(p.captureId!, { refundedAmountUsd: 0 });
    expect((await send(p.captureId!)).json()).toMatchObject({ processed: false });
    expect(await state()).toMatchObject({ status: 'CAPTURED', deposit: 'CAPTURED' });

    h.payment.captureMoney.set(p.captureId!, { refundedAmountUsd: 40 });
    expect((await send(p.captureId!)).json()).toMatchObject({ processed: true });
    expect(await state()).toEqual({ status: 'PARTIALLY_REFUNDED', refunded: '40.00', refundId: null, deposit: 'PARTIALLY_REFUNDED' });
    h.payment.captureMoney.set(p.captureId!, { refundedAmountUsd: 100 });
    await send(p.captureId!);
    await send(p.captureId!); // the total is read, never added up
    expect(await state()).toMatchObject({ status: 'REFUNDED', refunded: '100.00', deposit: 'REFUNDED' });

    expect((await send('ch_squarespace')).json()).toMatchObject({ processed: false });
    expect(JSON.stringify(await h.db.select().from(webhookEvents))).not.toMatch(/secret/i);
  });
});
