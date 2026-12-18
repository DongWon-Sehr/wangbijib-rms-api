// Legacy deposit_status confirm = still held at Squarespace: new-import mapping, re-import correction of rows imported
// as VOIDED, the legacy-refunded endpoint, and batches never touching legacy payments (data-model.md 8.2).
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activityLogs, outboxJobs, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { processOutboxBatch } from '../notifications/outbox.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { autoVoidVisitedDepositsJob, expirePendingPaymentsJob, holdSavedCardsJob } from '../payments/jobs.js';
import { createPaymentOutboxHandler } from '../payments/outbox-handler.js';
import { formatKstDate } from '../slots/policy.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const id = (n: number) => `cccccccc-0000-4000-8000-00000000000${n}`;
// The import's "today" is the real KST date of the run (not the harness clock).
const today = formatKstDate(new Date());
const HEADER = 'id,branch_id,reservation_date,customer_name,pax,status,deposit_status,deposit_amount,created_at';
const row = (n: number, date: string, deposit: string, amount = '100') =>
  `${id(n)},${BRANCH},${date} 1${n}:00:00,Guest,2,confirm,${deposit},${amount},2025-03-01 10:00:00`;
const ROWS = [
  row(1, '2099-01-10', 'confirm', '120'), // future confirm
  row(2, today, 'confirm'), // visit today: still held
  row(3, '2020-01-10', 'confirm'), // past visit: released
  row(4, '2099-01-10', 'refund'), // refunded
  row(5, '2099-01-11', 'confirm'), // its payment is not a legacy VOIDED one
  row(7, '2099-01-12', 'confirm'), // reservation depositStatus is not VOIDED
];

let h: Harness;
let superCookie: string;
let adminCookie: string;
let managerCookie: string;

beforeAll(async () => {
  h = await startHarness();
  superCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true));
  adminCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN'));
  managerCookie = await sessionCookie(h, await createAdmin(h, 'MANAGER', [BRANCH]));
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const upload = (mode: 'preview' | 'apply', lines: string[]) =>
  h.app.inject({
    method: 'POST',
    url: '/api/v1/admin/migration/reservations',
    headers: { cookie: superCookie, origin: CONSOLE_ORIGIN },
    payload: { mode, csv: [HEADER, ...lines].join('\n') },
  });
const pays = async () =>
  Object.fromEntries(
    (await h.db.select().from(reservationPayments).where(eq(reservationPayments.provider, 'legacy_squarespace'))).map((p) => [p.reservationId, p]),
  );
const depositOf = async (n: number) => (await h.db.select().from(reservations).where(eq(reservations.id, id(n))))[0]!;
const legacyRefunded = (n: number, cookie = adminCookie, key: string | null = randomUUID()) =>
  h.app.inject({
    method: 'POST',
    url: `/api/v1/admin/reservations/${id(n)}/deposit/legacy-refunded`,
    headers: { cookie, origin: CONSOLE_ORIGIN, ...(key ? { 'idempotency-key': key } : {}) },
    payload: {},
  });

describe('legacy deposits', () => {
  it('new import: confirm with a visit today+ -> CAPTURED, past confirm and refund -> VOIDED', async () => {
    const data = (await upload('apply', ROWS)).json().data;
    expect(data).toMatchObject({ inserted: 6, paymentsInserted: 6, depositCorrections: [], pastVisitDepositConfirm: 1 });
    const p = await pays();
    expect(p[id(1)]).toMatchObject({ status: 'CAPTURED', authorizedAmount: '120.00', capturedAmount: '120.00' });
    expect(p[id(1)]!.capturedAt).toEqual(new Date('2025-03-01T10:00:00+09:00'));
    expect(p[id(2)]!.status).toBe('CAPTURED');
    expect([p[id(3)]!.status, p[id(4)]!.status]).toEqual(['VOIDED', 'VOIDED']);
    expect((await depositOf(1)).depositStatus).toBe('CAPTURED');
    expect((await depositOf(3)).depositStatus).toBe('VOIDED');
  });

  it('re-import corrects only existing rows that are confirm, visit today+, and legacy VOIDED on both sides', async () => {
    // Back to what the first (pre-rule) import wrote: every legacy deposit VOIDED.
    await h.db.update(reservationPayments).set({ status: 'VOIDED', capturedAmount: null, capturedAt: null }).where(eq(reservationPayments.provider, 'legacy_squarespace'));
    await h.db.update(reservations).set({ depositStatus: 'VOIDED' }).where(inArray(reservations.id, [1, 2, 3, 4, 5, 7].map(id)));
    await h.db.update(reservationPayments).set({ provider: 'paypal' }).where(eq(reservationPayments.reservationId, id(5)));
    await h.db.update(reservations).set({ depositStatus: 'NA' }).where(eq(reservations.id, id(7)));
    // Edited in the new console since: must survive the correction.
    await h.db.update(reservations).set({ pax: 7, notes: 'edited' }).where(eq(reservations.id, id(1)));

    const lines = [...ROWS, row(6, '2099-01-13', 'confirm')]; // row 6 is new: inserted CAPTURED, not a correction
    const preview = (await upload('preview', lines)).json().data;
    const r1 = await depositOf(1);
    expect(preview).toMatchObject({ inserted: 1, existing: 6, pastVisitDepositConfirm: 1 });
    expect(preview.depositCorrections).toEqual([
      { id: id(2), reservationCode: (await depositOf(2)).reservationCode, branch: expect.any(String), visitDate: today, amount: 100 },
      { id: id(1), reservationCode: r1.reservationCode, branch: expect.any(String), visitDate: '2099-01-10', amount: 120 },
    ]);
    expect(r1.depositStatus).toBe('VOIDED'); // preview wrote nothing
    expect((await pays())[id(1)]!.status).toBe('VOIDED');

    const apply = (await upload('apply', lines)).json().data;
    expect(apply.depositCorrections.map((c: { id: string }) => c.id)).toEqual([id(2), id(1)]);
    const p = await pays();
    expect(p[id(1)]).toMatchObject({ status: 'CAPTURED', capturedAmount: '120.00' });
    expect(p[id(2)]!.status).toBe('CAPTURED');
    expect([p[id(3)]!.status, p[id(4)]!.status, p[id(7)]!.status]).toEqual(['VOIDED', 'VOIDED', 'VOIDED']);
    expect(p[id(6)]!.status).toBe('CAPTURED');
    expect(await depositOf(1)).toMatchObject({ depositStatus: 'CAPTURED', pax: 7, notes: 'edited' });
    expect((await depositOf(3)).depositStatus).toBe('VOIDED');
    expect((await depositOf(5)).depositStatus).toBe('VOIDED');
    expect((await depositOf(7)).depositStatus).toBe('NA');
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'LEGACY_RESERVATION_IMPORT'));
    expect(logs.at(-1)!.changesJson).toMatchObject({ depositCorrected: 2, depositCorrectedIds: [id(2), id(1)] });
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0);

    expect((await upload('apply', lines)).json().data.depositCorrections).toEqual([]); // already CAPTURED
  });

  it('legacy-refunded: ADMIN only, only a captured legacy deposit, no PG call or guest mail', async () => {
    expect((await legacyRefunded(1, managerCookie)).statusCode).toBe(403);
    expect((await legacyRefunded(1, adminCookie, null)).statusCode).toBe(400); // Idempotency-Key required
    const wrong = await legacyRefunded(3);
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error.code).toBe('LEGACY_REFUND_NOT_ALLOWED');

    // The PG refund route refuses a legacy deposit.
    const pg = await h.app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id(2)}/deposit/refund`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
      payload: { refundRate: 100, reason: 'test refund' },
    });
    expect(pg.statusCode).toBe(409);
    expect(pg.json().error.code).toBe('LEGACY_REFUND_MANUAL');

    const ok = await legacyRefunded(1);
    expect(ok.statusCode).toBe(200);
    const paymentId = (await pays())[id(1)]!.id;
    expect(ok.json().data).toEqual({ reservationId: id(1), paymentId, refundAmountUsd: 120, depositProcessing: 'COMPLETED' });
    expect((await pays())[id(1)]).toMatchObject({ status: 'REFUNDED', refundedAmount: '120.00' });
    expect((await pays())[id(1)]!.refundedAt).not.toBeNull();
    expect((await depositOf(1)).depositStatus).toBe('REFUNDED');
    const [log] = await h.db.select().from(activityLogs).where(and(eq(activityLogs.action, 'PAYMENT_LEGACY_REFUND'), eq(activityLogs.targetId, paymentId)));
    expect(log).toBeDefined();
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0);
    expect(h.payment.refundedIds).toEqual([]);
    expect((await legacyRefunded(1)).json().error.code).toBe('LEGACY_REFUND_NOT_ALLOWED'); // already refunded
  });

  it('every PG deposit action on a legacy CAPTURED deposit is a 4xx with no PG call (MANAGER buttons)', async () => {
    const managerAll = await sessionCookie(h, await createAdmin(h, 'MANAGER', [BRANCH]));
    const r2 = await depositOf(2);
    const before = (await pays())[id(2)];
    const call = (method: 'POST' | 'PATCH', path: string, payload: object) =>
      h.app.inject({
        method,
        url: `/api/v1/admin/reservations/${id(2)}${path}`,
        headers: { cookie: managerAll, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
        payload,
      });
    const codes = async (method: 'POST' | 'PATCH', path: string, payload: object) => {
      const res = await call(method, path, payload);
      return [res.statusCode, res.json().error.code];
    };
    expect(await codes('POST', '/deposit/refund', { refundRate: 50, reason: 'manager refund' })).toEqual([409, 'LEGACY_REFUND_MANUAL']);
    expect(await codes('POST', '/deposit/void', {})).toEqual([409, 'CONFLICT']);
    expect((await codes('POST', '/deposit/capture', {}))[0]).toBe(409); // not NO_SHOW, and nothing held
    // The no-show window check (harness clock vs real-date visit) may refuse first: any 409, never a capture.
    expect((await codes('PATCH', '/status', { version: r2.version, status: 'NO_SHOW', depositAction: 'CAPTURE_100' }))[0]).toBe(409);
    expect(await codes('PATCH', '/status', { version: r2.version, status: 'CANCELLED', depositAction: 'VOID', reason: 'x' })).toEqual([409, 'CONFLICT']);
    expect((await pays())[id(2)]).toEqual(before);
    expect((await depositOf(2)).status).toBe(r2.status);
    const p = h.payment;
    expect([p.voidedIds, p.capturedIds, p.refundedIds]).toEqual([[], [], []]);
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0);
  });

  it('payment batches leave legacy deposits alone (CAPTURED, VOIDED, REFUNDED with a past visit)', async () => {
    await h.db.update(reservations).set({ reservedDate: '2020-01-11' }).where(eq(reservations.id, id(2))); // CAPTURED
    await h.db.update(reservations).set({ reservedDate: '2020-01-12' }).where(eq(reservations.id, id(1))); // REFUNDED
    const before = await pays();
    const resBefore = await h.db.select().from(reservations);
    const outbox = {
      db: h.db,
      email: h.email,
      telegram: h.telegram,
      eventBus: h.eventBus,
      clock: h.clock,
      paymentJobHandler: createPaymentOutboxHandler(h.db, h.payment, h.eventBus, h.clock),
    };
    const cfg: NotificationRuntimeConfig = { manageTokenSecret: 'x'.repeat(32), bookingOrigin: 'https://booking.example.com', consoleOrigin: CONSOLE_ORIGIN, outbox };
    await expirePendingPaymentsJob(h.db, h.clock, h.eventBus);
    expect(await autoVoidVisitedDepositsJob(h.db, h.clock, outbox)).toBe(0);
    expect(await holdSavedCardsJob(h.db, h.clock, h.payment, cfg)).toEqual({ held: 0, failed: 0, dropped: 0, cancelled: 0 });
    await processOutboxBatch(outbox, 20);

    expect(await pays()).toEqual(before);
    expect(await h.db.select().from(reservations)).toEqual(resBefore);
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0);
    const p = h.payment;
    expect([p.voidedIds, p.capturedIds, p.refundedIds, p.savedCardHolds, p.deletedSavedCards]).toEqual([[], [], [], [], []]);
  });
});
