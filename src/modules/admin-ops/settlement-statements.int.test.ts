import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  activityLogs,
  branches,
  legacyReservationPayments,
  reservationPayments,
  reservations,
  settlementStatementItems,
  settlementStatements,
} from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';
import { toKrw } from './settlement-statements.js';

type Charge = typeof legacyReservationPayments.$inferInsert;

describe('settlement statements (PostgreSQL integration)', () => {
  let h: Harness;
  let A: string;
  let B: string;
  let admin: string;
  let manager: string;
  let seq = 0;

  beforeAll(async () => {
    h = await startHarness();
    const list = await h.db.select().from(branches).orderBy(asc(branches.displayOrder));
    [A, B] = [list[0]!.id, list[1]!.id];
    admin = await createAdmin(h, 'ADMIN');
    manager = await createAdmin(h, 'MANAGER', [A]);
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    h.clock.set('2026-12-24T00:00:00Z');
    await h.db.delete(settlementStatements);
    await h.db.delete(legacyReservationPayments);
    await h.db.delete(reservationPayments);
    await h.db.delete(reservations);
  });

  /** $100 paid and refunded, $4.70 fee left for the branch, unless told otherwise. */
  const charge = async (visitDate: string | null, over: Partial<Charge> = {}) =>
    (
      await h.db
        .insert(legacyReservationPayments)
        .values({
          source: 'paypal', externalId: `S${++seq}`, chargedAt: new Date('2026-09-10T00:00:00Z'), currency: 'USD', gross: '100', refundedAmount: '100', fee: '4.70',
          branchId: A, matchMethod: 'manual', visitDate, customerName: 'Secret Payer', customerEmail: 'secret@example.com', note: 'secret note', ...over,
        })
        .returning()
    )[0]!;
  const edit = (id: string, over: Partial<Charge>) => h.db.update(legacyReservationPayments).set(over).where(eq(legacyReservationPayments.id, id));
  const call = async (method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object, user = admin) =>
    h.app.inject({ method, url: `/api/v1/admin/${path}`, headers: { cookie: await sessionCookie(h, user), origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() }, ...(payload ? { payload } : {}) });
  const month = (m: string, rates: Record<string, number> = { USD: 1450.5 }) => ({ month: m, rateDate: `${m}-28`, rates });
  const confirm = (months: object[], over: object = {}) => call('POST', 'settlements/confirm', { months, ...over });
  const preview = async (over: object = {}) => {
    const res = await call('POST', 'settlements/confirm', { dryRun: true, ...over });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };
  const statements = async (user = admin, query = 'from=2026-01&to=2027-12') => (await call('GET', `settlements/statements?${query}`, undefined, user)).json().data;
  const ok = async (res: ReturnType<typeof confirm>) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(200);
    return r.json().data;
  };

  it('toKrw rounds each amount exactly, half up', () => {
    expect(toKrw(470, 1450.5)).toBe(6817); // 6817.35
    expect(toKrw(100, 1450.5)).toBe(1451); // exactly .5
    expect(toKrw(115, 1000)).toBe(1150); // 1.15 * 1000 is 1149.9999… in floating point
    expect(toKrw(9_999_999_999, 9999.9999)).toBe(999_999_989_900);
    expect(toKrw(0, 1450.5)).toBe(0);
  });

  it('dry run lists ended months with an amount, saves nothing; confirm freezes lines, rounds per line, audits; nothing personal in it', async () => {
    await charge('2026-10-05');
    await charge('2026-11-10');
    await charge('2026-11-11');
    await charge('2026-11-12', { refundedAmount: '0' }); // 95.30 for the branch
    await charge('2026-11-13', { branchId: B, fee: '0' }); // nothing owed: no statement for B
    await charge('2026-12-01'); // not ended
    const loose = await charge('2026-11-20', { branchId: null, matchMethod: null });

    const plan = await preview();
    expect(plan.months).toEqual([
      { month: '2026-10', currencies: ['USD'], rateDate: null, rates: {}, unmappedCount: 0 },
      { month: '2026-11', currencies: ['USD'], rateDate: null, rates: {}, unmappedCount: 1 },
    ]);
    expect(plan.items).toHaveLength(2);
    expect(plan.items[1]).toMatchObject({
      month: '2026-11', branchId: A, status: 'READY', amounts: [{ currency: 'USD', payToBranch: 95.3, dueFromBranch: 9.4 }],
      payToBranchKrw: null, dueFromBranchKrw: null, count: 3, adjustmentCount: 0, blockers: [],
    });
    expect(await statements()).toEqual([]);

    await edit(loose.id, { excluded: true });
    const done = await ok(confirm([month('2026-11')]));
    // 2 × 6817.35 → 2 × 6817, not round(13634.7) = 13635.
    expect(done.items).toEqual([expect.objectContaining({ status: 'CONFIRMED', payToBranchKrw: 138233, dueFromBranchKrw: 13634 })]);
    const list = await statements();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ branchId: A, month: '2026-11', status: 'CONFIRMED', rates: { USD: 1450.5 }, rateDate: '2026-11-28', payToBranchKrw: 138233, dueFromBranchKrw: 13634, paidOn: null });
    expect(list[0].items).toHaveLength(3);
    expect(list[0].items[0]).toMatchObject({ kind: 'CHARGE', originMonth: '2026-11', visitDate: '2026-11-10', fee: 4.7, dueFromBranch: 4.7, rate: 1450.5, dueFromBranchKrw: 6817 });
    expect(JSON.stringify(list)).not.toMatch(/secret|paypal/i);

    const [log] = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, list[0].id));
    expect(log).toMatchObject({ action: 'SETTLEMENT_CONFIRMED', actorId: admin });
    // The confirmed month's rate is offered for its other branches.
    await charge('2026-11-14', { branchId: B });
    expect((await preview({ months: [{ month: '2026-11' }] })).months[0]).toMatchObject({ rates: { USD: 1450.5 }, rateDate: '2026-11-28' });
  });

  it('refuses a month that has not ended (KST), missing months, rate date or rate, and bad rates', async () => {
    await charge('2026-12-05');
    await charge('2026-11-05');
    const code = async (body: object) => (await call('POST', 'settlements/confirm', body)).statusCode;
    expect(await code({ months: [month('2026-12')] })).toBe(400);
    expect(await code({ dryRun: true, months: [{ month: '2026-12' }] })).toBe(400);
    expect(await code({})).toBe(400);
    expect(await code({ months: [{ month: '2026-11', rates: { USD: 1400 } }] })).toBe(400);
    expect(await code({ months: [month('2026-11', {})] })).toBe(400);
    expect(await code({ months: [month('2026-11', { USD: 0 })] })).toBe(400);
    expect(await code({ months: [month('2026-11'), month('2026-11')] })).toBe(400);
    expect(await statements()).toEqual([]);
    h.clock.set('2026-12-31T14:59:59Z');
    expect(await code({ months: [month('2026-12')] })).toBe(400);
    h.clock.set('2026-12-31T15:00:00Z'); // 2027-01-01 00:00 KST
    expect(await code({ months: [month('2026-12')] })).toBe(200);
  });

  it('unknown fees, pending refunds and unlinked charges of that month block; a bulk confirm saves all or nothing', async () => {
    await charge('2026-10-05', { branchId: B });
    const unknown = await charge('2026-11-05', { source: 'eximbay', fee: null });
    const pending = await charge('2026-11-06', { refundedAmount: '0', refundPending: true });
    const loose = await charge('2026-11-07', { branchId: null, matchMethod: null });
    await charge('2026-12-07', { branchId: null, matchMethod: null }); // another month: does not matter
    await charge('2026-11-08', { fee: null, feeBearer: 'HQ' }); // costs the branch nothing: no blocker
    const unlinked = await confirm([month('2026-10'), month('2026-11')]);
    expect([unlinked.statusCode, unlinked.json().error.details]).toEqual([409, { reason: 'SETTLEMENT_UNMAPPED', months: [{ month: '2026-11', count: 1 }] }]);
    expect(await statements()).toEqual([]);
    await edit(loose.id, { excluded: true });
    const res = await confirm([month('2026-10'), month('2026-11')]);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({ reason: 'SETTLEMENT_BLOCKED', items: [{ month: '2026-11', branchId: A, status: 'BLOCKED' }] });
    expect(res.json().error.details.items[0].blockers).toEqual([
      { reason: 'REFUND_PENDING', reservationCode: null, chargeId: pending.id },
      { reason: 'FEE_UNKNOWN', reservationCode: null, chargeId: unknown.id },
    ]);
    expect(await statements()).toEqual([]);
    await edit(unknown.id, { fee: '1' });
    await edit(pending.id, { refundedAmount: '100' });
    await ok(confirm([month('2026-10'), month('2026-11')]));
    expect(await statements()).toHaveLength(2);
  });

  it('a month is confirmed once: asked again, or by two admins at the same time', async () => {
    await charge('2026-11-05');
    const both = await Promise.all([confirm([month('2026-11')]), confirm([month('2026-11')])]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await confirm([month('2026-11')], { branchIds: [A] })).json().error.details).toMatchObject({ reason: 'SETTLEMENT_ALREADY_CONFIRMED' });
    expect(await statements()).toHaveLength(1);
    // "Every branch" still works for the branches left.
    await charge('2026-11-06', { branchId: B });
    expect((await ok(confirm([month('2026-11')]))).items).toMatchObject([{ branchId: B }]);
  });

  it('a refund after confirmation leaves the statement alone and is adjusted once, at the old rate', async () => {
    const c = await charge('2026-10-05', { refundedAmount: '0' });
    await charge('2026-11-05');
    await ok(confirm([month('2026-10', { USD: 1400 })]));
    const before = (await statements())[0];
    await edit(c.id, { refundedAmount: '100', refundedAt: new Date('2026-12-01T00:00:00Z') });
    expect((await statements())[0]).toEqual(before);
    expect((await call('GET', 'settlements?from=2026-10-01&to=2026-10-31')).json().data.statements).toMatchObject([{ month: '2026-10', changedCount: 1 }]);

    await ok(confirm([month('2026-11', { USD: 1500 })]));
    const nov = (await statements(admin, 'from=2026-11&to=2026-11'))[0];
    expect(nov.items).toHaveLength(2);
    // +95.30 became -4.70: the whole 100 comes back.
    expect(nov.items[1]).toMatchObject({ kind: 'ADJUSTMENT', originMonth: '2026-10', payToBranch: 0, dueFromBranch: 100, rate: 1400, dueFromBranchKrw: 140000 });
    expect(nov).toMatchObject({ amounts: [{ currency: 'USD', payToBranch: 0, dueFromBranch: 104.7 }], dueFromBranchKrw: 147050 });
    expect((await call('GET', 'settlements?from=2026-10-01&to=2026-11-30')).json().data.statements).toMatchObject([{ changedCount: 0 }, { changedCount: 0 }]);

    h.clock.set('2027-01-05T00:00:00Z');
    await charge('2026-12-05');
    expect((await preview()).items).toMatchObject([{ month: '2026-12', count: 1, adjustmentCount: 0 }]);
  });

  it('a late-linked charge is an adjustment in a confirmed month, its own month otherwise; a bulk run sees its own earlier months', async () => {
    await charge('2026-09-05');
    await ok(confirm([month('2026-09', { USD: 1300 })]));
    const late = await charge('2026-09-20', { currency: 'JPY', gross: '10000', refundedAmount: '10000', fee: '400' });
    await charge('2026-10-05');
    await charge('2026-11-05');
    const plan = await preview();
    expect(plan.items).toMatchObject([
      { month: '2026-10', count: 1, adjustmentCount: 1 },
      { month: '2026-11', count: 1, adjustmentCount: 0 },
    ]);
    // September has no JPY rate, so October's is needed.
    expect(plan.months[0].currencies).toEqual(['JPY', 'USD']);
    expect((await confirm([month('2026-10'), month('2026-11')])).json().error.details).toMatchObject({ reason: 'RATE_REQUIRED', month: '2026-10', currency: 'JPY' });
    await ok(confirm([month('2026-11'), month('2026-10', { USD: 1450, JPY: 9.31 })]));
    const items = await h.db.select().from(settlementStatementItems).where(eq(settlementStatementItems.legacyPaymentId, late.id));
    expect(items).toMatchObject([{ kind: 'ADJUSTMENT', originMonth: '2026-09', rate: '9.3100', dueFromBranchKrw: 3724 }]);
  });

  it('moved to another branch: the old one gets it back, the new one gets the charge; moved back, all cancels out', async () => {
    const c = await charge('2026-10-05');
    await charge('2026-10-06', { branchId: B });
    await ok(confirm([month('2026-10', { USD: 1400 })]));
    await edit(c.id, { branchId: B });
    // No charges in November: the last ended month carries the adjustments alone.
    const nov = await ok(confirm([month('2026-11', {})]));
    expect(nov.items).toMatchObject([
      { branchId: A, count: 0, adjustmentCount: 1, amounts: [{ payToBranch: 4.7, dueFromBranch: 0 }], payToBranchKrw: 6580 },
      { branchId: B, count: 0, adjustmentCount: 1, amounts: [{ payToBranch: 0, dueFromBranch: 4.7 }], dueFromBranchKrw: 6580 },
    ]);
    await edit(c.id, { branchId: A });
    h.clock.set('2027-01-05T00:00:00Z');
    await ok(confirm([month('2026-12', {})]));
    const lines = await h.db.select().from(settlementStatementItems).where(eq(settlementStatementItems.legacyPaymentId, c.id));
    expect(lines.reduce((sum, l) => sum + l.payToBranchKrw - l.dueFromBranchKrw, 0)).toBe(-6580);
  });

  it('a visit date moved to a later month, or an exclusion, never settles a charge twice', async () => {
    const moved = await charge('2026-10-05');
    const out = await charge('2026-10-06');
    await ok(confirm([month('2026-10')]));
    await edit(moved.id, { visitDate: '2026-11-05' });
    await edit(out.id, { excluded: true, branchId: null });
    expect((await preview()).items).toMatchObject([{ month: '2026-11', count: 0, adjustmentCount: 1, amounts: [{ currency: 'USD', payToBranch: 4.7, dueFromBranch: 0 }] }]);
  });

  it('pay, unpay, cancel; a paid or later adjusted statement cannot be cancelled; a cancelled month can be confirmed again', async () => {
    const c = await charge('2026-10-05');
    await charge('2026-11-05');
    await ok(confirm([month('2026-10')]));
    const [oct] = await statements();
    const act = (id: string, what: string, body: object) => call('POST', `settlements/statements/${what}`, { ids: [id], ...body });
    expect((await act(oct.id, 'unpay', { reason: 'x' })).statusCode).toBe(409);
    expect((await act(oct.id, 'pay', { paidOn: '2026-02-31' })).statusCode).toBe(400);
    expect(await ok(act(oct.id, 'pay', { paidOn: '2026-12-02', note: 'bank' }))).toMatchObject([{ status: 'PAID', paidOn: '2026-12-02', paidNote: 'bank' }]);
    expect((await act(oct.id, 'pay', { paidOn: '2026-12-02' })).statusCode).toBe(409);
    expect((await act(oct.id, 'cancel', { reason: 'x' })).statusCode).toBe(409);
    expect((await act(oct.id, 'unpay', {})).statusCode).toBe(400);
    expect(await ok(act(oct.id, 'unpay', { reason: 'wrong date' }))).toMatchObject([{ status: 'CONFIRMED', paidOn: null, paidNote: null }]);

    await edit(c.id, { fee: '5.70' });
    await ok(confirm([month('2026-11')]));
    const nov = (await statements())[1];
    const refused = await act(oct.id, 'cancel', { reason: 'x' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toEqual({ reason: 'SETTLEMENT_ADJUSTED_LATER', month: '2026-11' });
    expect(await ok(act(nov.id, 'cancel', { reason: 'redo' }))).toMatchObject([{ status: 'CANCELLED' }]);
    await ok(act(oct.id, 'cancel', { reason: 'redo' }));
    expect(await statements()).toEqual([]);
    expect(await h.db.select().from(settlementStatements)).toHaveLength(2);
    expect((await ok(confirm([month('2026-10')]))).items).toMatchObject([{ count: 1, adjustmentCount: 0, amounts: [{ dueFromBranch: 5.7 }] }]);
    expect((await act('00000000-0000-4000-8000-000000000000', 'cancel', { reason: 'x' })).statusCode).toBe(404);
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, oct.id));
    expect(logs.map((l) => l.action).sort()).toEqual(['SETTLEMENT_CANCELLED', 'SETTLEMENT_CONFIRMED', 'SETTLEMENT_PAID', 'SETTLEMENT_UNPAID']);
  });

  it('several statements at once: all or none, cancelled newest first', async () => {
    const c = await charge('2026-10-05');
    await charge('2026-11-05');
    await ok(confirm([month('2026-10')]));
    await edit(c.id, { fee: '5.70' });
    await ok(confirm([month('2026-11')])); // holds an adjustment of October
    const ids = (await statements()).map((s: { id: string }) => s.id);
    const act = (what: string, body: object, list = ids) => call('POST', `settlements/statements/${what}`, { ids: list, ...body });
    const states = async () => (await statements()).map((s: { status: string; paidOn: string | null }) => [s.status, s.paidOn]);
    await ok(act('pay', { paidOn: '2026-12-01' }, [ids[0]]));
    expect((await act('pay', { paidOn: '2026-12-02' })).statusCode).toBe(409); // October is paid already
    expect((await act('pay', { paidOn: '2026-12-02' }, [ids[1], '00000000-0000-4000-8000-000000000000'])).statusCode).toBe(404);
    expect((await act('pay', { paidOn: '2026-12-02' }, [])).statusCode).toBe(400);
    expect(await states()).toEqual([['PAID', '2026-12-01'], ['CONFIRMED', null]]);
    await ok(act('pay', { paidOn: '2026-12-02' }, [ids[1]]));
    expect(await ok(act('unpay', { reason: 'x' }))).toHaveLength(2);
    expect(await states()).toEqual([['CONFIRMED', null], ['CONFIRMED', null]]);
    expect((await act('cancel', { reason: 'x' }, [ids[0]])).json().error.details.reason).toBe('SETTLEMENT_ADJUSTED_LATER');
    await ok(act('cancel', { reason: 'x' }));
    expect(await statements()).toEqual([]);
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'SETTLEMENT_CANCELLED'));
    expect(logs.filter((l) => ids.includes(l.targetId))).toHaveLength(2);
  });

  it('MANAGER: own branch only, no unmapped count, no actions; ADMIN gets every unassigned charge by year', async () => {
    await charge('2026-11-05');
    await charge('2026-11-05', { branchId: B });
    await charge(null, { branchId: null, matchMethod: null, chargedAt: new Date('2025-12-31T15:00:00Z') }); // 2026 in KST
    await charge(null, { branchId: null, matchMethod: null, chargedAt: new Date('2025-08-01T00:00:00Z') });
    await charge(null, { branchId: null, excluded: true });
    await ok(confirm([month('2026-11')]));
    expect((await statements(manager)).map((s: { branchId: string }) => s.branchId)).toEqual([A]);
    expect((await call('GET', `settlements/statements?from=2026-11&to=2026-11&branchIds=${B}`, undefined, manager)).statusCode).toBe(403);
    expect((await call('POST', 'settlements/confirm', { dryRun: true }, manager)).statusCode).toBe(403);
    const period = 'settlements?from=2026-11-01&to=2026-11-30';
    const mine = (await call('GET', period, undefined, manager)).json().data;
    expect(mine.unmapped).toBeNull();
    expect(mine.statements).toHaveLength(1);
    expect(mine.statements[0]).not.toHaveProperty('items');
    const unmapped = async (query: string) => (await call('GET', `settlements?${query}`)).json().data.unmapped;
    const all = { total: 2, years: [{ year: 2025, count: 1 }, { year: 2026, count: 1 }] };
    expect(await unmapped('from=2026-11-01&to=2026-11-30')).toEqual({ ...all, inPeriod: 0 });
    expect(await unmapped(`from=2026-01-01&to=2026-01-31&branchIds=${A}`)).toEqual({ ...all, inPeriod: 1 });
    expect(await unmapped('from=2025-08-01&to=2026-01-01')).toEqual({ ...all, inPeriod: 2 });
  });

  it('named branches: confirmed pairs are skipped, 409 only when nothing is left', async () => {
    await charge('2026-10-05');
    await ok(confirm([month('2026-10')], { branchIds: [A] }));
    await charge('2026-10-06', { branchId: B });
    await charge('2026-11-05');
    const done = await ok(confirm([month('2026-10'), month('2026-11')], { branchIds: [A, B] }));
    expect(done.items).toMatchObject([{ month: '2026-10', branchId: B }, { month: '2026-11', branchId: A }]);
    const again = await confirm([month('2026-10'), month('2026-11')], { branchIds: [A, B] });
    expect([again.statusCode, again.json().error.details.reason]).toEqual([409, 'SETTLEMENT_ALREADY_CONFIRMED']);
  });

  it('expected: a missing, extra or different item saves nothing; the previewed items pass', async () => {
    const c = await charge('2026-11-05');
    await charge('2026-11-05', { branchId: B });
    const pick = (list: Array<Record<string, unknown>>) => list.map(({ month, branchId, payToBranchKrw, dueFromBranchKrw }) => ({ month, branchId, payToBranchKrw, dueFromBranchKrw }));
    const seen = pick((await preview({ months: [month('2026-11')] })).items);
    expect(seen).toHaveLength(2);
    await edit(c.id, { fee: '5.70' });
    for (const expected of [seen, [], pick((await preview({ months: [month('2026-11')] })).items).slice(1)]) {
      const res = await confirm([month('2026-11')], { expected });
      expect([res.statusCode, res.json().error.details.reason]).toEqual([409, 'SETTLEMENT_CHANGED']);
    }
    await edit(c.id, { fee: '4.70' });
    expect((await confirm([month('2026-11')], { branchIds: [A], expected: seen })).statusCode).toBe(409);
    expect(await statements()).toEqual([]);
    await ok(confirm([month('2026-11')], { expected: [...seen].reverse() }));
  });

  it('paidNote is for ADMIN only', async () => {
    await charge('2026-11-05');
    await ok(confirm([month('2026-11')]));
    const [s] = await statements();
    await ok(call('POST', 'settlements/statements/pay', { ids: [s.id], paidOn: '2026-12-02', note: 'internal' }));
    const notes = async (user: string) => [(await statements(user))[0].paidNote, (await call('GET', 'settlements?from=2026-11-01&to=2026-11-30', undefined, user)).json().data.statements[0].paidNote];
    expect(await notes(admin)).toEqual(['internal', 'internal']);
    expect(await notes(manager)).toEqual([null, null]);
  });

  it('pendingAdjustments: the last ended month in any period that contains it, else a single ended month; own branches only, gone once confirmed', async () => {
    const own = await charge('2026-10-05');
    const other = await charge('2026-10-05', { branchId: B });
    await ok(confirm([month('2026-10')]));
    await edit(own.id, { fee: '5.70' });
    await edit(other.id, { fee: null });
    const pending = async (from: string, to: string, user = admin) => (await call('GET', `settlements?from=${from}&to=${to}`, undefined, user)).json().data.pendingAdjustments;
    expect(await pending('2026-11-01', '2026-11-30')).toEqual([{ month: '2026-11', branchId: A, count: 1 }, { month: '2026-11', branchId: B, count: 1 }]);
    expect(await pending('2026-01-01', '2026-12-31')).toEqual(await pending('2026-11-01', '2026-11-30'));
    expect(await pending('2026-10-01', '2026-11-30')).toHaveLength(2);
    expect(await pending('2026-11-01', '2026-11-30', manager)).toEqual([{ month: '2026-11', branchId: A, count: 1 }]);
    for (const [from, to] of [['2025-11-01', '2026-10-31'], ['2026-01-01', '2026-11-29'], ['2026-11-01', '2026-11-29'], ['2026-11-02', '2026-11-30'], ['2026-12-01', '2026-12-31'], ['2026-10-01', '2026-10-31']] as const) {
      expect(await pending(from, to)).toEqual([]);
    }
    await ok(confirm([month('2026-11')], { branchIds: [A] }));
    expect(await pending('2026-11-01', '2026-11-30')).toEqual([{ month: '2026-11', branchId: B, count: 1 }]);
    expect(await pending('2026-01-01', '2026-12-31')).toEqual([{ month: '2026-11', branchId: B, count: 1 }]);
    // An older open month with its own charge, seen alone, still tells its own adjustments.
    h.clock.set('2027-01-05T00:00:00Z');
    await charge('2026-11-05', { branchId: B });
    expect(await pending('2026-11-01', '2026-11-30')).toEqual([{ month: '2026-11', branchId: B, count: 1 }]);
  });

  it('month board: every month without gaps, each state, what the preview of that month says; manager sees own branches only', async () => {
    const board = async (user = admin) => (await call('GET', 'settlements/months', undefined, user)).json().data;
    const none = { payments: 0, unmapped: 0, unconfirmed: 0, confirmed: 0, paid: 0, ended: true };
    expect(await board()).toEqual({ unmappedTotal: 0, months: [{ ...none, month: '2026-12', ended: false }] });

    const loose = { branchId: null, matchMethod: null };
    const adjusted = await charge('2026-07-05');
    await charge('2026-07-05', { branchId: B });
    await charge('2026-09-05', { fee: null }); // blocked
    await charge('2026-09-06', { branchId: B, fee: '0' }); // nothing owed
    await charge('2026-09-07', loose);
    await charge('2026-12-05');
    await charge('2026-12-05', loose);
    await charge('2027-02-05', loose);
    await charge('2027-01-05'); // a later month without an unlinked charge
    await charge('2026-05-05', { ...loose, excluded: true });
    await ok(confirm([month('2026-07')]));
    const statementOfA = (await statements(manager))[0];
    await ok(call('POST', 'settlements/statements/pay', { ids: [statementOfA.id], paidOn: '2026-12-02' }));
    await edit(adjusted.id, { fee: '5.70' });

    const data = await board();
    expect(data).toEqual({
      unmappedTotal: 3,
      months: [
        { ...none, month: '2026-07', payments: 2, confirmed: 1, paid: 1 },
        { ...none, month: '2026-08' },
        { ...none, month: '2026-09', payments: 3, unmapped: 1, unconfirmed: 1 },
        { ...none, month: '2026-10' },
        { ...none, month: '2026-11', unconfirmed: 1 }, // only the adjustment of July
        { ...none, month: '2026-12', payments: 2, unmapped: 1, ended: false },
        { ...none, month: '2027-02', payments: 1, unmapped: 1, ended: false },
      ],
    });
    expect(data.months.reduce((sum: number, m: { unmapped: number }) => sum + m.unmapped, 0)).toBe(data.unmappedTotal);
    for (const m of data.months.filter((x: { ended: boolean }) => x.ended)) {
      const dialog = m.unconfirmed + m.confirmed + m.paid ? (await preview({ months: [{ month: m.month }] })).items.length : 0;
      expect([m.month, dialog]).toEqual([m.month, m.unconfirmed]);
    }

    const mine = await board(manager);
    expect(mine.unmappedTotal).toBeNull();
    expect(mine.months.map((m: { month: string }) => m.month)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(mine.months[0]).toEqual({ ...none, month: '2026-07', payments: 1, unmapped: null, paid: 1 });
    expect(mine.months[4]).toMatchObject({ unmapped: null, unconfirmed: 1 });
  });

  it('a statement committed between two reads does not break the preview or the overview', async () => {
    const c = await charge('2026-11-05');
    for (const read of [() => call('POST', 'settlements/confirm', { dryRun: true }), () => call('GET', 'settlements?from=2026-11-01&to=2026-11-30')]) {
      let reading: ReturnType<typeof read>;
      await h.db.transaction(async (tx) => {
        const [s] = await tx
          .insert(settlementStatements)
          .values({ branchId: A, month: '2026-11', rates: { USD: 1 }, rateDate: '2026-11-30', payToBranchKrw: 0, dueFromBranchKrw: 5, confirmedAt: h.clock.now() })
          .returning();
        await tx.insert(settlementStatementItems).values({
          statementId: s!.id, kind: 'CHARGE', legacyPaymentId: c.id, originMonth: '2026-11', chargedAt: c.chargedAt, currency: 'USD', captured: '100', refunded: '100', fee: '4.70',
          feeBearer: 'BRANCH', branchPaid: false, payToBranch: '0', dueFromBranch: '4.70', rate: '1', payToBranchKrw: 0, dueFromBranchKrw: 5,
        });
        // The reader has seen no statement and now waits for the items.
        await tx.execute(sql`LOCK TABLE settlement_statement_items IN ACCESS EXCLUSIVE MODE`);
        reading = read();
        await expect.poll(async () => (await h.db.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted`)).length, { timeout: 5000 }).toBeGreaterThan(0);
      });
      const res = await reading!;
      expect(res.statusCode, res.body).toBe(200);
      await h.db.delete(settlementStatements);
    }
  });

  it('branch transfer takes the linked charge along, before and after its month is confirmed', async () => {
    const book = async (code: string) =>
      (
        await h.db
          .insert(reservations)
          .values({
            reservationCode: code, branchId: A, reservedDate: '2026-11-20', slotTime: '18:00', reservedAt: new Date('2026-11-20T09:00:00Z'), pax: 4,
            guestName: 'Guest', guestEmail: `${code}@example.com`, guestPhone: '+14155553999', status: 'CONFIRMED',
          })
          .returning()
      )[0]!;
    const transfer = async (r: { id: string; version: number }) => {
      const res = await call('POST', `reservations/${r.id}/transfer`, { version: r.version, targetBranchId: B, reservedDate: '2026-12-28', slotTime: '18:00', allowOverbooking: true, reason: 'moved' });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data.id as string;
    };
    const stored = async (id: string) => (await h.db.select().from(legacyReservationPayments).where(eq(legacyReservationPayments.id, id)))[0];
    const [open, settled] = [await book('WBJ-MOVE01'), await book('WBJ-MOVE02')];
    const early = await charge(null, { reservationId: open.id });
    const late = await charge(null, { reservationId: settled.id });
    expect(await stored(early.id)).toMatchObject({ branchId: A });

    const next = await transfer(open);
    expect(await stored(early.id)).toMatchObject({ reservationId: next, branchId: B });
    expect((await ok(confirm([month('2026-11')]))).items).toMatchObject([{ branchId: A, count: 1 }]);
    await transfer(settled);
    expect(await stored(late.id)).toMatchObject({ branchId: B });

    h.clock.set('2027-01-05T00:00:00Z');
    expect((await preview()).items).toMatchObject([
      { month: '2026-12', branchId: A, count: 0, adjustmentCount: 1, amounts: [{ payToBranch: 4.7, dueFromBranch: 0 }] },
      { month: '2026-12', branchId: B, count: 2, adjustmentCount: 0, amounts: [{ payToBranch: 0, dueFromBranch: 9.4 }] },
    ]);
  });

  it('new payments settle too, and deleting the reservation afterwards keeps the statement', async () => {
    const [r] = await h.db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-STMT01', branchId: A, reservedDate: '2026-11-30', slotTime: '18:00', reservedAt: new Date('2026-11-30T09:00:00Z'), pax: 10,
        guestName: 'Secret Guest', guestEmail: 'guest@example.com', guestPhone: '+14155553999', status: 'CANCELLED', depositStatus: 'REFUNDED',
      })
      .returning();
    await h.db.insert(reservationPayments).values({
      reservationId: r!.id, provider: 'stripe', authorizedAmount: '100', capturedAmount: '100', capturedAt: new Date('2026-12-01T03:00:00Z'), refundedAmount: '100', providerFee: '4.70', netAmount: '95.30', status: 'REFUNDED',
    });
    const legacy = await charge(null, { reservationId: r!.id });
    await ok(confirm([month('2026-11')]));
    const before = await statements();
    expect(before[0].items).toHaveLength(2);
    expect((await call('DELETE', `reservations/${r!.id}`)).statusCode).toBe(204);
    expect(await statements()).toEqual(before);
    expect(before[0].items.every((i: { reservationCode: string }) => i.reservationCode === 'WBJ-STMT01')).toBe(true);
    expect(await h.db.select().from(settlementStatementItems).where(eq(settlementStatementItems.legacyPaymentId, legacy.id))).toHaveLength(1);
    expect((await call('GET', 'settlements?from=2026-11-01&to=2026-11-30')).json().data.statements[0].changedCount).toBe(0);
    const cancel = await call('POST', 'settlements/statements/cancel', { ids: [before[0].id], reason: 'x' });
    expect([cancel.statusCode, cancel.json().error.details]).toEqual([409, { reason: 'SETTLEMENT_PAYMENT_DELETED' }]);
    expect(await statements()).toEqual(before);
  });

  it('a reservation is deletable only once nothing of its payments is left to settle', async () => {
    let n = 0;
    const paid = async (over: Partial<typeof reservationPayments.$inferInsert> = {}) => {
      const [r] = await h.db
        .insert(reservations)
        .values({
          reservationCode: `WBJ-DEL00${++n}`, branchId: A, reservedDate: '2026-11-20', slotTime: '18:00', reservedAt: new Date('2026-11-20T09:00:00Z'), pax: 10,
          guestName: 'Guest', guestEmail: `d${n}@example.com`, guestPhone: '+14155553999', status: 'CANCELLED', depositStatus: 'REFUNDED',
        })
        .returning();
      const [p] = await h.db
        .insert(reservationPayments)
        .values({
          reservationId: r!.id, provider: 'stripe', authorizedAmount: '100', capturedAmount: '100', capturedAt: new Date('2026-11-20T03:00:00Z'), refundedAmount: '100', providerFee: '4.70', status: 'REFUNDED', ...over,
        })
        .returning();
      return { id: r!.id, paymentId: p!.id };
    };
    const del = async (r: { id: string }) => {
      const res = await call('DELETE', `reservations/${r.id}`);
      return res.statusCode === 409 ? res.json().error.details.reason : res.statusCode;
    };
    const zero = await paid({ providerFee: '0' });
    expect(await del(zero)).toBe(204);
    const unknown = await paid({ providerFee: null });
    expect(await del(unknown)).toBe('SETTLEMENT_PENDING');
    await h.db.update(reservationPayments).set({ providerFee: '4.70' }).where(eq(reservationPayments.id, unknown.paymentId));
    expect(await del(unknown)).toBe('SETTLEMENT_PENDING');

    const moved = await paid();
    const later = await paid({ refundedAmount: null, status: 'CAPTURED' });
    await ok(confirm([month('2026-11')]));
    expect(await del(unknown)).toBe(204);
    // Its old branch still has to get the fee back, the new one to pay it.
    await h.db.update(reservations).set({ branchId: B }).where(eq(reservations.id, moved.id));
    expect(await del(moved)).toBe('SETTLEMENT_PENDING');
    // Refunded after the confirmation: pending until the next statement adjusts it.
    await h.db.update(reservationPayments).set({ refundedAmount: '100', status: 'REFUNDED' }).where(eq(reservationPayments.id, later.paymentId));
    expect(await del(later)).toBe('SETTLEMENT_PENDING');
    h.clock.set('2027-01-05T00:00:00Z');
    await charge('2026-12-05');
    await charge('2026-12-05', { branchId: B });
    await ok(confirm([month('2026-12')], { branchIds: [A] }));
    expect(await del(later)).toBe(204);
    expect(await del(moved)).toBe('SETTLEMENT_PENDING');
    await ok(confirm([month('2026-11')], { branchIds: [B] }));
    expect(await del(moved)).toBe(204);
  });

  it('a charge already paid to the branch, refunded after confirmation: the refund is adjusted', async () => {
    const c = await charge('2026-10-05', { branchPaid: true, refundedAmount: '0' });
    await ok(confirm([month('2026-10')]));
    expect((await statements())[0].amounts).toEqual([{ currency: 'USD', payToBranch: 0, dueFromBranch: 4.7 }]);
    await edit(c.id, { manualRefundAmount: '100', manualRefundedAt: new Date('2026-12-01T00:00:00Z') });
    expect((await preview()).items).toMatchObject([{ month: '2026-11', adjustmentCount: 1, amounts: [{ payToBranch: 0, dueFromBranch: 100 }] }]);
  });
});
