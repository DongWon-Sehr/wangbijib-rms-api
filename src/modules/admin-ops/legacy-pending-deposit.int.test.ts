// Legacy deposit_status pending (deposit never paid on the old site): LEGACY_PENDING + payment-link mail on import and
// re-upload, paid on the manage page like AUTH_FAILED, auto-cancelled at the deadline, one reminder (data-model.md 8.2).
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { activityLogs, outboxJobs, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../scripts/migrate-legacy-lib.js';
import { createPayPalOutboxHandler } from '../payments/outbox-handler.js';
import { holdSavedCardsJob } from '../payments/jobs.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { sendLegacyDepositRemindersJob } from '../notifications/visit-reminder.js';
import { addDaysYmd, formatKstDate } from '../slots/policy.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const id = (n: number) => `ffffffff-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
// The import's "now" is the real time of the run, so every date is relative to the real KST date.
const today = formatKstDate(new Date());
const day = (n: number) => addDaysYmd(today, n);
const HEADER = 'id,branch_id,reservation_date,customer_name,pax,email,status,deposit_status,deposit_amount,created_at';
const row = (n: number, date: string, pax: number, opts: { deposit?: string; status?: string; email?: string } = {}) =>
  `${id(n)},${BRANCH},${date} 18:00:00,Guest ${n},${pax},${opts.email ?? `guest${n}@example.com`},${opts.status ?? 'confirm'},${opts.deposit ?? 'pending'},0,2025-03-01 10:00:00`;

let h: Harness;
let superCookie: string;
let cfg: NotificationRuntimeConfig;

beforeAll(async () => {
  h = await startHarness();
  h.clock.set(new Date().toISOString());
  superCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true));
  const outbox = {
    db: h.db,
    email: h.email,
    telegram: h.telegram,
    eventBus: h.eventBus,
    clock: h.clock,
    paypalJobHandler: createPayPalOutboxHandler(h.db, h.payment, h.eventBus, h.clock),
  };
  cfg = { manageTokenSecret: fixtureEnvSource.MANAGE_TOKEN_SECRET!, bookingOrigin: 'https://booking.example.com', consoleOrigin: CONSOLE_ORIGIN, outbox };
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
const res = async (n: number) => (await h.db.select().from(reservations).where(eq(reservations.id, id(n))))[0]!;
const mails = async (n: number, code = 'LEGACY_DEPOSIT_PENDING') =>
  (await h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, id(n)))).filter(
    (j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === code,
  );
const token = async (n: number) => {
  const r = await res(n);
  return issueManageToken(fixtureEnvSource.MANAGE_TOKEN_SECRET!, r.id, r.manageTokenVersion);
};

const ROWS = [
  row(1, day(30), 10), // -> LEGACY_PENDING, $100
  row(2, day(30), 8), // 8 or fewer: no deposit, NA
  row(3, day(2), 12), // deadline passed (visit within 3 days): LEGACY_PENDING, no mail, staff call
  row(4, '2020-01-10', 12), // past visit: LEGACY_PENDING, no mail
  row(5, day(31), 12, { status: 'cancel' }), // cancelled: NA
  row(6, day(32), 25), // -> LEGACY_PENDING, $200
  row(7, day(33), 10, { email: '' }), // no email: LEGACY_PENDING, no mail, staff call
  row(8, day(20), 10), // -> LEGACY_PENDING; pays later
  row(9, day(21), 10), // -> LEGACY_PENDING; party reduced to 8
];

describe('legacy pending deposits', () => {
  it('preview lists the rows without writing; apply converts and queues one payment-link mail each', async () => {
    const preview = (await upload('preview', ROWS)).json().data;
    expect(preview.legacyDepositPending.map((p: { id: string }) => p.id)).toEqual([id(8), id(9), id(1), id(6)]);
    expect(preview.legacyDepositPending[0]).toMatchObject({ visitDate: day(20), amount: 100, existing: false });
    expect(preview.legacyDepositManual).toEqual([
      expect.objectContaining({ id: id(4), visitDate: '2020-01-10', reason: 'PAST_VISIT' }),
      expect.objectContaining({ id: id(3), visitDate: day(2), reason: 'DEADLINE_PASSED' }),
      expect.objectContaining({ id: id(7), reason: 'NO_EMAIL' }),
    ]);
    expect(await h.db.select().from(reservations)).toHaveLength(0);
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0);

    const apply = (await upload('apply', ROWS)).json().data;
    expect(apply.legacyDepositPending).toHaveLength(4);
    expect(await res(1)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'LEGACY_PENDING', depositAmount: '100.00' });
    expect(await res(6)).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositAmount: '200.00' });
    for (const n of [2, 5]) expect((await res(n)).depositStatus).toBe('NA');
    for (const n of [3, 4, 7]) {
      expect(await res(n)).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositAmount: '100.00' });
      expect(await mails(n)).toHaveLength(0);
    }
    // Past the deadline the guest cannot open a checkout: staff call instead.
    const late = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${await token(3)}` })).json().data;
    expect(late).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositRetryDeadline: null });
    const lateRetry = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await token(3)}`, payload: { version: (await res(3)).version, notes: 'hi' } });
    expect(lateRetry.json().data).toMatchObject({ requiresAdditionalDeposit: false });
    expect(await h.db.select().from(reservationPayments)).toHaveLength(0);
    const [mail] = await mails(1);
    expect(await mails(2)).toHaveLength(0);
    const payload = mail!.payloadJson as { to: string; html: string };
    expect(payload.to).toBe('guest1@example.com');
    expect(payload.html).toContain('has not been paid yet');
    expect(payload.html).toContain('11:59 PM (Korea time)');
    // Only the guest mail: no telegram for an import.
    expect((await h.db.select().from(outboxJobs)).every((j) => j.jobType === 'EMAIL_SEND')).toBe(true);
    const [log] = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'LEGACY_RESERVATION_IMPORT'));
    expect(log!.changesJson).toMatchObject({ legacyDepositPending: 4, legacyDepositManual: 3, legacyDepositManualIds: [id(4), id(3), id(7)] });

    // Re-upload: nothing converts or mails twice.
    expect((await upload('apply', ROWS)).json().data).toMatchObject({ legacyDepositPending: [], legacyDepositManual: [] });
    expect(await mails(1)).toHaveLength(1);
  });

  it('re-upload backfills already-imported NA rows (upcoming and past), once, never one with a payment or 8 or fewer', async () => {
    const base = {
      branchId: BRANCH, slotTime: '18:00:00', pax: 10, guestName: 'Old Import', guestPhone: '+14155550000',
      guestCountryCode: 'US', status: 'CONFIRMED' as const, depositStatus: 'NA' as const, depositAmount: '0', privateNotes: LEGACY_PRIVATE_NOTE_MARKER,
    };
    await h.db.insert(reservations).values([
      { ...base, id: id(10), reservationCode: 'WBJ-OLD010', reservedDate: day(40), reservedAt: new Date(`${day(40)}T18:00:00+09:00`), guestEmail: 'old10@example.com' },
      { ...base, id: id(11), reservationCode: 'WBJ-OLD011', reservedDate: day(41), reservedAt: new Date(`${day(41)}T18:00:00+09:00`), guestEmail: 'old11@example.com' },
      { ...base, id: id(12), reservationCode: 'WBJ-OLD012', reservedDate: '2021-05-01', reservedAt: new Date('2021-05-01T18:00:00+09:00'), guestEmail: 'old12@example.com' },
      { ...base, id: id(13), reservationCode: 'WBJ-OLD013', reservedDate: day(1), reservedAt: new Date(`${day(1)}T18:00:00+09:00`), guestEmail: 'old13@example.com' },
      { ...base, id: id(14), reservationCode: 'WBJ-OLD014', reservedDate: day(42), reservedAt: new Date(`${day(42)}T18:00:00+09:00`), guestEmail: 'old14@example.com', pax: 8 },
      { ...base, id: id(15), reservationCode: 'WBJ-OLD015', reservedDate: day(43), reservedAt: new Date(`${day(43)}T18:00:00+09:00`), guestEmail: 'old15@example.com' },
    ]);
    await h.db.insert(reservationPayments).values({ reservationId: id(11), provider: 'paypal', authorizedAmount: '100.00', status: 'EXPIRED' });
    const lines = [row(10, day(40), 10), row(11, day(41), 10), row(12, '2021-05-01', 10), row(13, day(1), 10), row(14, day(42), 10), row(15, day(43), 10, { deposit: 'n/a' })];
    const before = await h.db.select().from(reservations).where(inArray(reservations.id, [10, 11, 12, 13, 14, 15].map(id)));
    const preview = (await upload('preview', lines)).json().data;
    expect(preview.legacyDepositPending.map((p: { id: string }) => p.id)).toEqual([id(10)]);
    expect(preview.legacyDepositManual.map((p: { id: string; reason: string }) => [p.id, p.reason])).toEqual([[id(12), 'PAST_VISIT'], [id(13), 'DEADLINE_PASSED']]);
    expect(await h.db.select().from(reservations).where(inArray(reservations.id, [10, 11, 12, 13, 14, 15].map(id)))).toEqual(before);

    const data = (await upload('apply', lines)).json().data;
    expect(data).toMatchObject({ inserted: 0, existing: 6 });
    expect(data.legacyDepositPending).toEqual([expect.objectContaining({ id: id(10), reservationCode: 'WBJ-OLD010', existing: true, amount: 100 })]);
    expect(await res(10)).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositAmount: '100.00' });
    expect(await res(12)).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositAmount: '100.00' });
    expect((await res(13)).depositStatus).toBe('LEGACY_PENDING');
    for (const n of [11, 14, 15]) expect((await res(n)).depositStatus).toBe('NA'); // has a payment / 8 guests / CSV not pending
    expect(await mails(10)).toHaveLength(1);
    expect(await mails(12)).toHaveLength(0);
    expect(await mails(13)).toHaveLength(0);
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'LEGACY_RESERVATION_IMPORT'));
    expect(logs.at(-1)!.changesJson).toMatchObject({ legacyDepositPending: 1, legacyDepositManual: 2, legacyDepositManualIds: [id(12), id(13)] });

    const after = await h.db.select().from(reservations).where(inArray(reservations.id, [10, 11, 12, 13, 14, 15].map(id)));
    expect((await upload('apply', lines)).json().data).toMatchObject({ legacyDepositPending: [], legacyDepositManual: [] });
    expect(await h.db.select().from(reservations).where(inArray(reservations.id, [10, 11, 12, 13, 14, 15].map(id)))).toEqual(after);
    expect(await mails(10)).toHaveLength(1);
  });

  it('the guest pays on the manage page like a refused hold, and the normal deposit rules apply after', async () => {
    const t = await token(8);
    const detail = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${t}` })).json().data;
    const deadline = new Date(`${day(18)}T00:00:00+09:00`).toISOString(); // D-2 00:00 KST
    expect(detail).toMatchObject({ depositStatus: 'LEGACY_PENDING', depositRetryDeadline: deadline, totalAuthorizedAmountUsd: 0 });

    const r = await res(8);
    const retry = (await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${t}`, payload: { version: r.version } })).json().data;
    expect(retry).toMatchObject({ requiresAdditionalDeposit: true, reauthorizationReason: 'DEPOSIT_RETRY', newDepositAmountUsd: 100 });
    const paid = await h.app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${t}/paypal/authorize-additional`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: retry.paypal.orderId },
    });
    expect(paid.json().data).toMatchObject({ depositStatus: 'AUTHORIZED', totalAuthorizedAmountUsd: 100 });
    expect(await res(8)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTHORIZED' });
  });

  it('a party reduced to 8 owes no deposit any more (NA, never auto-cancelled)', async () => {
    const r = await res(9);
    const out = (await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await token(9)}`, payload: { version: r.version, pax: 8 } })).json().data;
    expect(out).toMatchObject({ requiresAdditionalDeposit: false, depositStatus: 'NA', depositRetryDeadline: null });
    expect(await res(9)).toMatchObject({ pax: 8, depositStatus: 'NA', depositAmount: '0.00' });
  });

  it('one reminder from 10:00 KST the day before the last payment day', async () => {
    const at = (ymd: string, hhmm: string) => h.clock.set(new Date(`${ymd}T${hhmm}:00+09:00`).toISOString());
    // id(1): visit day(30), last payment day day(27), reminder from day(26) 10:00 KST.
    at(day(25), '10:00');
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 0 });
    at(day(26), '09:59');
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 0 });
    // The payment-link mail went out under 24 hours ago (e.g. imported that morning): no reminder yet.
    const [first] = await mails(1);
    await h.db.update(outboxJobs).set({ createdAt: new Date(`${day(26)}T08:00:00+09:00`) }).where(eq(outboxJobs.id, first!.id));
    at(day(26), '10:00');
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 0 });
    await h.db.update(outboxJobs).set({ createdAt: new Date(`${day(1)}T08:00:00+09:00`) }).where(eq(outboxJobs.id, first!.id));
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 1 });
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 0 });
    at(day(27), '12:00'); // a missed reminder still goes on the last day
    expect(await sendLegacyDepositRemindersJob(h.db, cfg)).toEqual({ sent: 0 });
    expect(await mails(1)).toHaveLength(2);
  });

  it('unpaid by the deadline: cancelled free of charge with the legacy reason', async () => {
    const at = (iso: string) => h.clock.set(iso);
    at(new Date(new Date(`${day(28)}T00:00:00+09:00`).getTime() - 60_000).toISOString());
    const job = () => holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect(await job()).toMatchObject({ cancelled: 0 });
    at(new Date(`${day(28)}T00:00:00+09:00`).toISOString());
    expect(await job()).toMatchObject({ cancelled: 1 }); // id(1); id(6) visits later
    expect(await res(1)).toMatchObject({ status: 'CANCELLED', cancelReason: 'DEPOSIT_UNPAID', depositStatus: 'LEGACY_PENDING' });
    expect((await res(6)).status).toBe('CONFIRMED');
    const [cancelMail] = await mails(1, 'BOOKING_CANCELLED');
    expect((cancelMail!.payloadJson as { html: string }).html).toContain('the deposit was not paid by the deadline');
    expect(await job()).toMatchObject({ cancelled: 0 });
    // Rows that never got the payment-link mail (no email, deadline or visit already passed) are never auto-cancelled.
    at(new Date(`${day(60)}T00:00:00+09:00`).toISOString());
    expect(await job()).toMatchObject({ cancelled: 2 }); // id(6) and the backfilled id(10)
    for (const n of [3, 4, 7, 12, 13]) expect(await res(n)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'LEGACY_PENDING' });
    const legacyRows = await h.db.select().from(reservations).where(and(inArray(reservations.id, [id(2), id(3)]), eq(reservations.status, 'CONFIRMED')));
    expect(legacyRows).toHaveLength(2); // NA rows untouched
  });
});
