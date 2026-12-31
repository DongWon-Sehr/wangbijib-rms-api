// Staff-made 9+ reservations owe the deposit (payment-and-deposit-policy.md 3.6): DEPOSIT_PENDING + the deposit payment
// request mail on create, staff alert when it cannot be mailed, kept on branch transfer.
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { activityLogs, bookingPolicy, branches, mailTemplates, outboxJobs, reservationPayments, reservations, telegramChannels } from '../../infra/db/schema/index.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { seedMailTemplates } from '../../infra/db/seed-mail-templates.js';
import { createPaymentOutboxHandler } from '../payments/outbox-handler.js';
import { expirePendingPaymentsJob, holdSavedCardsJob } from '../payments/jobs.js';
import { sendLegacyDepositRemindersJob } from '../notifications/visit-reminder.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness, NINE_PLUS_DEPOSIT_TIERS } from '../../test-support/harness.js';

let h: Harness;
let cookie: string;
let jongno: string;
let central: string;
let cfg: NotificationRuntimeConfig;

beforeAll(async () => {
  h = await startHarness(); // 2026-12-24 09:00 KST
  // These cases pin the 9+ tiers (8 = no deposit): no 5-8 tier.
  await h.db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });
  cookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true));
  jongno = (await h.db.select().from(branches).where(eq(branches.slug, 'jongno')))[0]!.id;
  central = (await h.db.select().from(branches).where(eq(branches.slug, 'myeongdong-central')))[0]!.id;
  await h.db.update(branches).set({ telegramChatId: '-100jongno' }).where(eq(branches.id, jongno));
  await h.db.insert(telegramChannels).values({ code: 'HQ', chatId: '-100hq' }).onConflictDoUpdate({ target: telegramChannels.code, set: { chatId: '-100hq' } });
  const outbox = { db: h.db, email: h.email, telegram: h.telegram, eventBus: h.eventBus, clock: h.clock, paymentJobHandler: createPaymentOutboxHandler(h.db, h.payment, h.eventBus, h.clock) };
  cfg = { manageTokenSecret: fixtureEnvSource.MANAGE_TOKEN_SECRET!, bookingOrigin: 'https://booking.example.com', consoleOrigin: CONSOLE_ORIGIN, outbox };
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const call = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) =>
  h.app.inject({ method, url: `/api/v1/admin/reservations${url}`, headers: { cookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() }, payload });
let phone = 0;
const create = async (reservedDate: string, pax: number, slotTime = '18:00') => {
  const res = await call('POST', '', {
    branchId: jongno, reservedDate, slotTime, pax, guestName: 'Group Guest', guestEmail: `g${++phone}@example.com`,
    guestPhone: `+1415555${String(1000 + ++phone)}`, allowOverbooking: false,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as { id: string; version: number; status: string; depositStatus: string; depositAmountUsd: number; depositDueAt: string | null };
};
const manageToken = async (id: string) => {
  const [r] = await h.db.select().from(reservations).where(eq(reservations.id, id));
  return issueManageToken(fixtureEnvSource.MANAGE_TOKEN_SECRET!, r!.id, r!.manageTokenVersion);
};
const jobs = (reservationId: string) => h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, reservationId)).orderBy(asc(outboxJobs.createdAt));
const depositMails = async (reservationId: string) =>
  (await jobs(reservationId)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_REQUESTED');
const paxMails = async (reservationId: string) =>
  (await jobs(reservationId)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'PAX_INCREASE_REQUESTED');
const mailsOf = async (reservationId: string, code: string) =>
  (await jobs(reservationId)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === code);
const amountMails = (reservationId: string) => mailsOf(reservationId, 'DEPOSIT_AMOUNT_CHANGED');
const modifiedMails = (reservationId: string) => mailsOf(reservationId, 'BOOKING_MODIFIED');
const htmlOf = (job: { payloadJson: unknown }) => (job.payloadJson as { html: string }).html;
const openRequest = async (reservationId: string) =>
  (await h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, reservationId))).filter(
    (p) => p.paymentKind === 'INCREMENTAL' && p.status === 'CREATED',
  );
const staffAlerts = async (reservationId: string) =>
  (await jobs(reservationId)).filter((j) => j.jobType === 'TELEGRAM_SEND' && (j.payloadJson as { text: string }).text.includes('예약금 미결제'));

describe('staff-made 9+ reservation deposit request', () => {
  it('the seeded template is renamed and opens with a thank-you for every guest', async () => {
    const [t] = await h.db.select().from(mailTemplates).where(eq(mailTemplates.systemCode, 'DEPOSIT_REQUESTED'));
    expect(t!.name).toBe('예약금 결제 요청');
    expect(t!.bodyHtml).toContain('thank you for your reservation. A deposit of [[deposit_amount]] is required');
    expect(t!.bodyHtml).not.toContain('previous website');
    expect(t!.bodyHtml).toContain('by the payment deadline.</b>');
  });

  // Now: 2026-12-24 09:00 KST. Pay within 1 hour of the request (payment-and-deposit-policy.md 3.6, owner 2026.12.18).
  const kst = (s: string) => new Date(`${s}+09:00`).toISOString();
  const NOW = '2026-12-24T00:00:00.000Z';
  const status = async (id: string) => (await h.db.select().from(reservations).where(eq(reservations.id, id)))[0]!;

  it.each([['next month', '2027-01-20', '18:00'], ['same day', '2026-12-24', '18:00']])(
    'created with 9+ (%s): DEPOSIT_PENDING at the online tier, deadline = +1 hour, one request mail',
    async (_, date, slot) => {
      const r = await create(date, 25, slot);
      expect(r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 200, depositDueAt: kst('2026-12-24T10:00:00') });
      const [mail] = await depositMails(r.id);
      expect(mail!.requestKey).toBe(`deposit-request:${r.id}:${Date.parse(kst('2026-12-24T10:00:00'))}`);
      const html = (mail!.payloadJson as { html: string }).html;
      expect(html).toContain('thank you for your reservation');
      expect(html).toContain('Payment deadline:</strong> Dec 24, 2026, 10:00 AM (Korea time)');
      expect(await staffAlerts(r.id)).toHaveLength(0);
      const page = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${await manageToken(r.id)}` })).json().data;
      expect(page.depositRetryDeadline).toBe(kst('2026-12-24T10:00:00'));
    },
  );

  it('2-hour block: 9+ refused (422) under 2 hours before the visit, 8 allowed; console and guest 8 -> 9 edits refused too', async () => {
    h.clock.set(kst('2026-12-24T17:00:00')); // visit 18:30 is 1.5 hours away
    const res = await call('POST', '', {
      branchId: jongno, reservedDate: '2026-12-24', slotTime: '18:30', pax: 10, guestName: 'Late Group', guestEmail: 'late@example.com',
      guestPhone: '+14155559999', allowOverbooking: false,
    });
    expect([res.statusCode, res.json().error.code]).toEqual([422, 'DEPOSIT_REQUEST_TOO_LATE']);
    const small = await create('2026-12-24', 8, '18:30');
    expect(small.depositStatus).toBe('NA');
    const edit = await call('PATCH', `/${small.id}`, { version: small.version, pax: 9, allowOverbooking: false });
    expect([edit.statusCode, edit.json().error.code]).toEqual([422, 'DEPOSIT_REQUEST_TOO_LATE']);
    const guest = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await manageToken(small.id)}`, payload: { version: small.version, pax: 9 } });
    expect([guest.statusCode, guest.json().error.code]).toEqual([422, 'DEPOSIT_REQUEST_TOO_LATE']);
    const guestSmall = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await manageToken(small.id)}`, payload: { version: small.version, pax: 7 } });
    expect(guestSmall.statusCode).toBe(200); // 8 or fewer: unaffected
    h.clock.set(NOW);
  });

  it('guest change raising the deposit: refused under 2 hours before the visit (19 -> 20); same amount (9 -> 11) allowed', async () => {
    const big = await create('2026-12-24', 19, '19:00');
    const nine = await create('2026-12-24', 9, '19:30');
    // Both paid: the $100 deposit is held on the card.
    for (const r of [big, nine]) {
      await h.db.update(reservations).set({ depositStatus: 'AUTHORIZED', depositDueAt: null }).where(eq(reservations.id, r.id));
      await h.db.insert(reservationPayments).values({
        reservationId: r.id, provider: 'paypal', authorizedAmount: '100.00', status: 'AUTHORIZED', authorizationId: `AUTH-${r.id}`, expiresAt: new Date('2027-01-20T00:00:00Z'),
      });
    }
    h.clock.set(kst('2026-12-24T17:45:00'));
    const up = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await manageToken(big.id)}`, payload: { version: big.version, pax: 20 } });
    expect([up.statusCode, up.json().error.code]).toEqual([422, 'DEPOSIT_REQUEST_TOO_LATE']);
    const same = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await manageToken(nine.id)}`, payload: { version: nine.version, pax: 11 } });
    expect(same.statusCode, same.body).toBe(200);
    expect((await status(nine.id)).pax, same.body).toBe(11);
    h.clock.set(NOW);
  });

  it('no reminder for a staff request; unpaid at the deadline: auto-cancelled', async () => {
    const r = await create('2027-01-24', 10);
    for (const at of ['2026-12-24T09:50:00', '2026-12-25T10:00:00']) {
      h.clock.set(kst(at));
      await sendLegacyDepositRemindersJob(h.db, cfg);
    }
    expect(await depositMails(r.id)).toHaveLength(1);
    h.clock.set(kst('2026-12-24T09:59:00'));
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await status(r.id)).status).toBe('CONFIRMED');
    h.clock.set(kst('2026-12-24T10:00:00'));
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect(await status(r.id)).toMatchObject({ status: 'CANCELLED', cancelReason: 'DEPOSIT_UNPAID' });
    h.clock.set(NOW);
  });

  it('branch transfer keeps the owed deposit and deadline: new reservation re-requested', async () => {
    const r = await create('2027-02-10', 30);
    const moved = await call('POST', `/${r.id}/transfer`, { version: r.version, targetBranchId: central, reservedDate: '2027-02-12', allowOverbooking: false, reason: 'guest asked' });
    expect(moved.statusCode).toBe(201);
    const next = moved.json().data as { id: string };
    expect(next).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 300, depositDueAt: kst('2026-12-24T10:00:00') });
    expect(await depositMails(next.id)).toHaveLength(1);
  });

  it('a moved imported reservation already past its deadline (never mailed): staff alert, not auto-cancelled', async () => {
    const r = await create('2027-03-10', 12);
    await h.db
      .update(reservations)
      .set({ depositDueAt: new Date(kst('2026-12-20T00:00:00')), privateNotes: LEGACY_PRIVATE_NOTE_MARKER })
      .where(eq(reservations.id, r.id));
    const moved = await call('POST', `/${r.id}/transfer`, { version: r.version, targetBranchId: central, allowOverbooking: false, reason: 'guest moved' });
    expect(moved.statusCode, moved.body).toBe(201);
    const next = moved.json().data as { id: string };
    expect(await depositMails(next.id)).toHaveLength(0);
    expect((await staffAlerts(next.id))[0]!.payloadJson).toMatchObject({ text: expect.stringContaining('결제 기한이 지나') });
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await status(next.id)).status).toBe('CONFIRMED');
  });

  it('template turned off: handled like no email (staff alert, still auto-cancelled at the deadline)', async () => {
    await h.db.update(mailTemplates).set({ isActive: false }).where(eq(mailTemplates.systemCode, 'DEPOSIT_REQUESTED'));
    const r = await create('2027-01-26', 10);
    await h.db.update(mailTemplates).set({ isActive: true }).where(eq(mailTemplates.systemCode, 'DEPOSIT_REQUESTED'));
    expect(await depositMails(r.id)).toHaveLength(0);
    expect((await staffAlerts(r.id))[0]!.payloadJson).toMatchObject({ text: expect.stringContaining('결제 안내 메일 템플릿이 꺼져 있어') });
    h.clock.set(kst('2026-12-24T10:00:00'));
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await status(r.id)).status).toBe('CANCELLED');
    h.clock.set(NOW);
  });

  it('staff pax edit while pending: 19 -> 20 asks for $200 by the same deadline (size and amount wait); back to 12 drops the request; down to 8 drops the deposit', async () => {
    const r = await create('2027-01-29', 19);
    expect(r.depositAmountUsd).toBe(100);
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false })).json().data;
    expect(up).toMatchObject({
      pax: 19, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100, depositDueAt: r.depositDueAt,
      pendingPaxChange: { pax: 20, depositAmountUsd: 200, expiresAt: r.depositDueAt, cancelsIfUnpaid: true },
    });
    const back = (await call('PATCH', `/${r.id}`, { version: up.version, pax: 12, allowOverbooking: false })).json().data;
    expect(back).toMatchObject({ pax: 12, depositAmountUsd: 100, depositDueAt: r.depositDueAt, pendingPaxChange: null });
    expect(await openRequest(r.id)).toHaveLength(0);
    // The unsent 20 / $200 mail is closed with the replaced request; the guest was never asked, so the original request goes out
    // for 12 guests and $100 (the first one was closed by the raise).
    expect(await amountMails(r.id)).toEqual([expect.objectContaining({ status: 'DONE', lastError: 'Cancelled: staff request ended' })]);
    const requests = await depositMails(r.id);
    expect(requests.map((m) => m.status).sort()).toEqual(['DONE', 'PENDING']);
    const fresh = requests.find((m) => m.status === 'PENDING')!;
    expect(htmlOf(fresh)).toContain('$100');
    expect(htmlOf(fresh)).not.toContain('$200');
    expect(await modifiedMails(r.id)).toHaveLength(1); // the decrease only
    const down = (await call('PATCH', `/${r.id}`, { version: back.version, pax: 8, allowOverbooking: false })).json().data;
    expect(down).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0, depositDueAt: null });
    h.clock.set(kst('2026-12-24T11:00:00'));
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await status(r.id)).status).toBe('CONFIRMED');
    h.clock.set(NOW);
  });

  it('branch transfer of a refused hold (AUTH_FAILED): status, amount and the refused payment move; guest re-notified', async () => {
    const r = await create('2027-02-20', 12);
    await h.db.update(reservations).set({ depositStatus: 'AUTH_FAILED', depositDueAt: null }).where(eq(reservations.id, r.id));
    const [failed] = await h.db
      .insert(reservationPayments)
      .values({ reservationId: r.id, provider: 'stripe', authorizedAmount: '100.00', status: 'FAILED' })
      .returning({ id: reservationPayments.id });
    const moved = await call('POST', `/${r.id}/transfer`, { version: r.version, targetBranchId: central, allowOverbooking: false, reason: 'guest moved' });
    expect(moved.statusCode, moved.body).toBe(201);
    const next = moved.json().data as { id: string };
    expect(next).toMatchObject({ depositStatus: 'AUTH_FAILED', depositAmountUsd: 100, depositDueAt: null });
    const [pay] = await h.db.select().from(reservationPayments).where(eq(reservationPayments.id, failed!.id));
    expect(pay!.reservationId).toBe(next.id);
    const notices = (await jobs(next.id)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_AUTH_FAILED');
    expect(notices).toHaveLength(1);
  });

  it('legacy-paid (old Squarespace link) is refused for a staff-made reservation', async () => {
    const r = await create('2027-01-28', 10);
    const res = await call('POST', `/${r.id}/deposit/legacy-paid`, { amountUsd: 100 });
    expect([res.statusCode, res.json().error.code]).toEqual([409, 'LEGACY_PAID_NOT_ALLOWED']);
  });
});

// Staff raising the party into a higher deposit tier (payment-and-deposit-policy.md 3.4.1, owner 2026.12.24): the new size
// applies only when the guest pays within an hour; unpaid, the reservation stays as it was (never cancelled).
describe('staff party increase waits for the deposit', () => {
  const kst = (s: string) => new Date(`${s}+09:00`).toISOString();
  const NOW = '2026-12-24T00:00:00.000Z';
  const row = async (id: string) => (await h.db.select().from(reservations).where(eq(reservations.id, id)))[0]!;
  const hold = async (id: string, usd: number) => {
    await h.db.update(reservations).set({ depositStatus: 'AUTHORIZED', depositAmount: usd.toFixed(2), depositDueAt: null }).where(eq(reservations.id, id));
    await h.db.insert(reservationPayments).values({
      reservationId: id, provider: 'paypal', orderId: `ORD-${id}`, authorizationId: `AUTH-${id}`, authorizedAmount: usd.toFixed(2), status: 'AUTHORIZED',
      authorizedAt: new Date(NOW), expiresAt: new Date('2027-01-21T00:00:00Z'),
    });
  };

  it('8 -> 12: pax stays 8, request row + mail (new size, deposit, deadline), console and manage page show it', async () => {
    const r = await create('2027-01-12', 8);
    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 12, allowOverbooking: false });
    expect(up.statusCode, up.body).toBe(200);
    expect(up.json().data).toMatchObject({
      pax: 8, depositStatus: 'NA', depositDueAt: null,
      pendingPaxChange: { pax: 12, depositAmountUsd: 100, expiresAt: kst('2026-12-24T10:00:00'), cancelsIfUnpaid: false },
    });
    const [req] = await openRequest(r.id);
    expect(req).toMatchObject({ orderId: null, authorizedAmount: '100.00', baseVersion: up.json().data.version, rawPayload: { requestedBy: 'STAFF' } });
    expect(await depositMails(r.id)).toHaveLength(0);
    const [mail] = await paxMails(r.id);
    const html = (mail!.payloadJson as { html: string }).html;
    expect(html).toContain('updated your party size to 12 guests');
    expect(html).toContain('$100');
    expect(html).toContain('Payment deadline:</strong> Dec 24, 2026, 10:00 AM (Korea time)');
    const list = (await h.app.inject({ method: 'GET', url: '/api/v1/admin/reservations?dateType=reserved&dateFrom=2027-01-12&dateTo=2027-01-12', headers: { cookie } })).json().data;
    expect(list.find((x: { id: string }) => x.id === r.id).pendingPaxChange).toMatchObject({ pax: 12 });
    const page = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${await manageToken(r.id)}` })).json().data;
    expect(page).toMatchObject({ pax: 8, depositRetryDeadline: null, staffPaxRequest: { pax: 12, newDepositAmountUsd: 100, expiresAt: kst('2026-12-24T10:00:00') } });
  });

  it('unpaid at the deadline: request expires, reservation stays CONFIRMED with the old size', async () => {
    const r = await create('2027-01-13', 8);
    await call('PATCH', `/${r.id}`, { version: r.version, pax: 9, allowOverbooking: false });
    h.clock.set(kst('2026-12-24T10:00:00'));
    await expirePendingPaymentsJob(h.db, h.clock, h.eventBus);
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect(await row(r.id)).toMatchObject({ status: 'CONFIRMED', pax: 8, depositStatus: 'NA' });
    expect(await openRequest(r.id)).toHaveLength(0);
    // Its request mail, still unsent, can no longer be paid.
    expect(await paxMails(r.id)).toEqual([expect.objectContaining({ status: 'DONE', lastError: 'Cancelled: staff request ended' })]);
    const detail = (await h.app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${r.id}`, headers: { cookie } })).json().data;
    expect(detail.pendingPaxChange).toBeNull();
    h.clock.set(NOW);
  });

  it('11 -> 21 on a held $100: guest pays $200 from the manage page within the hour, then 21 applies and the old hold is released', async () => {
    const r = await create('2027-01-14', 11);
    await hold(r.id, 100);
    const v = (await row(r.id)).version;
    const up = (await call('PATCH', `/${r.id}`, { version: v, pax: 21, allowOverbooking: false })).json().data;
    expect(up).toMatchObject({ pax: 11, depositStatus: 'AUTHORIZED', pendingPaxChange: { pax: 21, depositAmountUsd: 200 } });
    h.clock.set(kst('2026-12-24T09:55:00'));
    const token = await manageToken(r.id);
    const pay = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.version, pax: 21 } });
    expect(pay.statusCode, pay.body).toBe(200);
    // The guest's checkout keeps the staff deadline (10:00), not 10 minutes from now.
    expect(pay.json().data).toMatchObject({ requiresAdditionalDeposit: true, newDepositAmountUsd: 200, paymentExpiresAt: kst('2026-12-24T10:00:00') });
    const [order] = await openRequest(r.id);
    expect(order!.rawPayload).toMatchObject({ requestedBy: 'STAFF' });
    const done = await h.app.inject({
      method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId: order!.orderId },
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(await row(r.id)).toMatchObject({ pax: 21, depositStatus: 'AUTHORIZED', depositAmount: '200.00' });
    h.clock.set(NOW);
  });

  it('a memo edit keeps the request payable; another pax edit replaces it; same tier (9 -> 11 on $100) applies at once', async () => {
    const r = await create('2027-01-15', 8);
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 10, allowOverbooking: false })).json().data;
    const memo = (await call('PATCH', `/${r.id}`, { version: up.version, internalNotes: 'window seat', allowOverbooking: false })).json().data;
    const [kept] = await openRequest(r.id);
    expect(kept).toMatchObject({ baseVersion: memo.version, pendingChangesJson: { pax: 10 } });
    expect(memo.pendingPaxChange).toMatchObject({ pax: 10 });
    const other = (await call('PATCH', `/${r.id}`, { version: memo.version, pax: 7, allowOverbooking: false })).json().data;
    expect(other).toMatchObject({ pax: 7, pendingPaxChange: null });
    expect(await openRequest(r.id)).toHaveLength(0);
    expect(await paxMails(r.id)).toEqual([expect.objectContaining({ status: 'DONE', lastError: 'Cancelled: staff request ended' })]);

    const nine = await create('2027-01-16', 9);
    await hold(nine.id, 100);
    const same = (await call('PATCH', `/${nine.id}`, { version: (await row(nine.id)).version, pax: 11, allowOverbooking: false })).json().data;
    expect(same).toMatchObject({ pax: 11, pendingPaxChange: null });
  });

  it('8 -> 12 open, the guest edits notes: the request stays open and payable; paying applies 12', async () => {
    const r = await create('2027-01-10', 8);
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 12, allowOverbooking: false })).json().data;
    h.clock.set(kst('2026-12-24T09:30:00'));
    try {
      const token = await manageToken(r.id);
      const notes = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.version, notes: 'high chair please' } });
      expect(notes.statusCode, notes.body).toBe(200);
      expect(notes.json().data).toMatchObject({ pax: 8, staffPaxRequest: { pax: 12, expiresAt: kst('2026-12-24T10:00:00') } });
      expect(await openRequest(r.id)).toHaveLength(1);
      expect(await paxMails(r.id)).toEqual([expect.objectContaining({ status: 'PENDING' })]);
      const pay = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: notes.json().data.version, pax: 12 } });
      expect(pay.statusCode, pay.body).toBe(200);
      expect(pay.json().data).toMatchObject({ requiresAdditionalDeposit: true, newDepositAmountUsd: 100, paymentExpiresAt: kst('2026-12-24T10:00:00') });
      const [order] = await openRequest(r.id);
      const done = await h.app.inject({
        method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId: order!.orderId },
      });
      expect(done.statusCode, done.body).toBe(200);
      expect(await row(r.id)).toMatchObject({ pax: 12, notes: 'high chair please' });
    } finally {
      h.clock.set(NOW);
    }
  });

  it('no email: branch + HQ told to pass the manage link on; unpaid keeps the old size', async () => {
    const noEmail = await create('2027-01-17', 8);
    await h.db.update(reservations).set({ guestEmail: '' }).where(eq(reservations.id, noEmail.id));
    await call('PATCH', `/${noEmail.id}`, { version: noEmail.version, pax: 10, allowOverbooking: false });
    expect(await paxMails(noEmail.id)).toHaveLength(0);
    const alerts = await staffAlerts(noEmail.id);
    expect(alerts.map((a) => (a.payloadJson as { targetType: string }).targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect((alerts[0]!.payloadJson as { text: string }).text).toContain(
      '직원 연락 필요: 고객 이메일이 없어 인원 변경(8→10명) 결제 안내 메일을 보내지 못했습니다. 10:00까지 예약 관리 링크를 전달해 주세요(미결제 시 원래 인원 유지).',
    );
  });

  it('saved card (not held yet): 11 -> 21 raises the amount to hold at once, no request', async () => {
    const r = await create('2027-01-18', 11);
    await h.db.update(reservations).set({ depositStatus: 'CARD_SAVED', depositAmount: '100.00', depositDueAt: null }).where(eq(reservations.id, r.id));
    await h.db.insert(reservationPayments).values({ reservationId: r.id, provider: 'stripe', orderId: `seti_${r.id}`, authorizedAmount: '100.00', status: 'CARD_SAVED' });
    const up = (await call('PATCH', `/${r.id}`, { version: (await row(r.id)).version, pax: 21, allowOverbooking: false })).json().data;
    expect(up).toMatchObject({ pax: 21, depositStatus: 'CARD_SAVED', depositAmountUsd: 200, pendingPaxChange: null });
    const [saved] = (await h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, r.id)));
    expect(saved!.authorizedAmount).toBe('200.00');
    // One deposit-change mail (no pay button, no deadline) in place of the change mail.
    const mails = await amountMails(r.id);
    expect(mails).toHaveLength(1);
    const html = htmlOf(mails[0]!);
    expect(html).toContain('The restaurant has changed your party size to <strong>21</strong> guests, and the deposit for your reservation is now <strong>$200 USD</strong>.');
    expect(html).toContain('The new deposit will be held on your saved card on <strong>Jan 15, 2027');
    expect(html).not.toContain('Pay Deposit');
    expect(html).not.toContain('cancelled automatically');
    expect(await modifiedMails(r.id)).toHaveLength(0);
  });

  it('staff 9 -> 20 on an unpaid request (DEPOSIT_PENDING): 20 and $200 wait for payment by the original deadline; one deposit-change mail; only $200 is payable; paying applies 20 and notifies', async () => {
    const r = await create('2027-01-12', 9, '20:00'); // within the PayPal window
    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false });
    expect(up.statusCode, up.body).toBe(200);
    const due = kst('2026-12-24T10:00:00');
    expect(up.json().data).toMatchObject({
      pax: 9, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100, depositDueAt: due,
      pendingPaxChange: { pax: 20, depositAmountUsd: 200, expiresAt: due },
    });
    const [req] = await openRequest(r.id);
    expect(req).toMatchObject({ authorizedAmount: '200.00', pendingExpiresAt: new Date(due), rawPayload: { requestedBy: 'STAFF' } });
    // The unsent $100 request is closed; no DEPOSIT_REQUESTED re-send, no BOOKING_MODIFIED, no party-increase mail.
    expect(await depositMails(r.id)).toEqual([expect.objectContaining({ status: 'DONE', lastError: 'Cancelled: deposit amount changed' })]);
    expect(await modifiedMails(r.id)).toHaveLength(0);
    expect(await paxMails(r.id)).toHaveLength(0);
    const mails = await amountMails(r.id);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.requestKey).toMatch(new RegExp(`^deposit-amount-changed:${r.id}:`));
    const html = htmlOf(mails[0]!);
    expect(html).toContain(
      'The restaurant has asked to change your party size to <strong>20</strong> guests. The deposit for the new party size is <strong>$200 USD</strong>, and the change is confirmed once it is paid.',
    );
    expect(html).toContain(
      'by</strong> <strong>Dec 24, 2026, 10:00 AM (Korea time)</strong>. If it is not paid by then, your reservation will be cancelled automatically, free of charge.',
    );
    expect(html).toContain('Pay Deposit');
    expect(html).toContain('What changed');

    // Manage page: the request is shown; the old $100 payment is refused while it is open.
    const token = await manageToken(r.id);
    const page = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${token}` })).json().data;
    expect(page).toMatchObject({ pax: 9, depositAmountUsd: 100, depositRetryDeadline: due, staffPaxRequest: { pax: 20, newDepositAmountUsd: 200, expiresAt: due, cancelsIfUnpaid: true } });
    const v = up.json().data.version;
    for (const payload of [{ version: v }, { version: v, pax: 9 }, { version: v, pax: 15 }]) {
      const old = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload });
      expect([old.statusCode, old.json().error.code]).toEqual([409, 'STAFF_PAX_REQUEST_OPEN']);
    }

    h.clock.set(kst('2026-12-24T09:50:00'));
    const pay = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: v, pax: 20 } });
    expect(pay.statusCode, pay.body).toBe(200);
    expect(pay.json().data).toMatchObject({ requiresAdditionalDeposit: true, reauthorizationReason: 'DEPOSIT_RETRY', newDepositAmountUsd: 200, paymentExpiresAt: due });
    const [order] = await openRequest(r.id);
    expect(order!.rawPayload).toMatchObject({ requestedBy: 'STAFF' });
    const done = await h.app.inject({
      method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId: order!.orderId },
    });
    expect(done.statusCode, done.body).toBe(200);
    const paid = await row(r.id);
    expect(paid).toMatchObject({ pax: 20, depositAmount: '200.00', depositDueAt: null });
    expect(['AUTHORIZED', 'CARD_SAVED']).toContain(paid.depositStatus);
    // The usual post-payment notifications: change mail, Telegram 예약 변경, activity log.
    expect(await modifiedMails(r.id)).toHaveLength(1);
    expect((await jobs(r.id)).some((j) => j.jobType === 'TELEGRAM_SEND' && (j.payloadJson as { text: string }).text.includes('예약 변경'))).toBe(true);
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, r.id));
    expect(logs.some((l) => l.actorType === 'GUEST' && 'pax' in l.changesJson)).toBe(true);
    // Paid: the deadline no longer cancels it.
    h.clock.set(kst('2026-12-24T10:01:00'));
    await expirePendingPaymentsJob(h.db, h.clock, h.eventBus);
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await row(r.id)).status).toBe('CONFIRMED');
    h.clock.set(NOW);

    const today = await create('2026-12-24', 9, '18:00');
    // Still payable at 16:30 (past its deadline, a raise is a headcount correction: see below).
    await h.db.update(reservations).set({ depositDueAt: new Date(kst('2026-12-24T17:00:00')) }).where(eq(reservations.id, today.id));
    h.clock.set(kst('2026-12-24T16:30:00'));
    const late = await call('PATCH', `/${today.id}`, { version: today.version, pax: 20, allowOverbooking: false });
    expect(late.statusCode, late.body).toBe(422);
    expect(late.json().error.code).toBe('DEPOSIT_REQUEST_TOO_LATE');
    // Fewer guests never ask for more: allowed in the last 2 hours, no new mail.
    const fewer = await call('PATCH', `/${today.id}`, { version: today.version, pax: 8, allowOverbooking: false });
    expect(fewer.statusCode, fewer.body).toBe(200);
    expect(await depositMails(today.id)).toHaveLength(1);
    h.clock.set(NOW);
  });

  it('staff 9 -> 20 on a refused hold (AUTH_FAILED): $200 request by the same deadline, one deposit-change mail, old checkout dead; decrease mails no deposit mail', async () => {
    const r = await create('2027-01-13', 9, '19:00'); // within the PayPal window
    await h.db.update(reservations).set({ depositStatus: 'AUTH_FAILED', depositDueAt: null }).where(eq(reservations.id, r.id));
    const authFailedMails = async () =>
      (await jobs(r.id)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_AUTH_FAILED');
    // An unsent refused-hold mail with the old amount (queued for later).
    await h.db.insert(outboxJobs).values({
      jobType: 'EMAIL_SEND', reservationId: r.id, requestKey: `old-auth-failed:${r.id}`, nextAttemptAt: new Date('2027-01-01T00:00:00Z'),
      payloadJson: { to: 'x@example.com', subject: 's', html: '$100', systemTemplateCode: 'DEPOSIT_AUTH_FAILED' },
    });
    // The guest opened the payment screen at $100 before staff changed the party.
    const token = await manageToken(r.id);
    const open = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: r.version, pax: 9 } });
    expect(open.statusCode, open.body).toBe(200);
    expect(open.json().data).toMatchObject({ requiresAdditionalDeposit: true, reauthorizationReason: 'DEPOSIT_RETRY', newDepositAmountUsd: 100 });
    const [checkout] = await openRequest(r.id);

    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false });
    expect(up.statusCode, up.body).toBe(200);
    // AUTH_FAILED deadline: 00:00 KST two days before the 2027-01-13 visit (shown as 11:59 PM the day before).
    const due = kst('2027-01-11T00:00:00');
    expect(up.json().data).toMatchObject({ pax: 9, depositStatus: 'AUTH_FAILED', depositAmountUsd: 100, depositDueAt: null, pendingPaxChange: { pax: 20, depositAmountUsd: 200, expiresAt: due } });
    const mails = await authFailedMails();
    expect(mails.find((m) => m.requestKey === `old-auth-failed:${r.id}`)).toMatchObject({ status: 'DONE', lastError: 'Cancelled: deposit amount changed' });
    expect(mails).toHaveLength(1); // no refused-hold re-send
    const fresh = await amountMails(r.id);
    expect(fresh).toHaveLength(1);
    expect(htmlOf(fresh[0]!)).toContain('<strong>$200 USD</strong>');
    expect(htmlOf(fresh[0]!)).toContain('<strong>Jan 10, 2027, 11:59 PM (Korea time)</strong>');
    expect(await modifiedMails(r.id)).toHaveLength(0);
    expect(await depositMails(r.id)).toHaveLength(1); // only the create-time request; no DEPOSIT_REQUESTED for AUTH_FAILED

    // The old $100 checkout is expired (only the $200 request is open): completing it fails, nothing is authorized.
    expect(await openRequest(r.id)).toEqual([expect.objectContaining({ authorizedAmount: '200.00', rawPayload: { requestedBy: 'STAFF' } })]);
    const late = await h.app.inject({
      method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`,
      headers: { 'idempotency-key': randomUUID() }, payload: { orderId: checkout!.orderId },
    });
    expect([late.statusCode, late.json().error.code]).toEqual([409, 'VERSION_CONFLICT']);
    // The old amount is refused; paying the request prices $200 with the request's deadline.
    const old = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.json().data.version, pax: 9 } });
    expect([old.statusCode, old.json().error.code]).toEqual([409, 'STAFF_PAX_REQUEST_OPEN']);
    const again = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.json().data.version, pax: 20 } });
    expect(again.json().data).toMatchObject({ newDepositAmountUsd: 200, paymentExpiresAt: due });

    const down = await call('PATCH', `/${r.id}`, { version: up.json().data.version, pax: 8, allowOverbooking: false });
    expect(down.statusCode, down.body).toBe(200);
    expect(down.json().data).toMatchObject({ pax: 8, depositStatus: 'NA', depositAmountUsd: 0, pendingPaxChange: null });
    expect(await amountMails(r.id)).toHaveLength(1);
    expect(await modifiedMails(r.id)).toHaveLength(1); // the decrease gets the ordinary change mail
    expect(await openRequest(r.id)).toHaveLength(0); // the $200 checkout opened above is expired by the decrease too
  });

  it('unpaid request on an unpaid deposit: at the original deadline the whole reservation is cancelled and the request expires; no email: staff told', async () => {
    const r = await create('2027-01-19', 10);
    await h.db.update(reservations).set({ guestEmail: '' }).where(eq(reservations.id, r.id));
    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false });
    expect(up.json().data).toMatchObject({ pax: 10, pendingPaxChange: { pax: 20, depositAmountUsd: 200 } });
    expect(await amountMails(r.id)).toHaveLength(0);
    expect((await staffAlerts(r.id)).some((a) => (a.payloadJson as { text: string }).text.includes('인원 10→20명 변경 요청(예약금 $200.00)'))).toBe(true);
    h.clock.set(kst('2026-12-24T10:00:00'));
    await expirePendingPaymentsJob(h.db, h.clock, h.eventBus);
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect(await row(r.id)).toMatchObject({ status: 'CANCELLED', pax: 10, cancelReason: 'DEPOSIT_UNPAID' });
    expect(await openRequest(r.id)).toHaveLength(0);
    h.clock.set(NOW);
  });

  it('guest lowers an unpaid 20 ($200 owed) to 10 then 8: applied at once, owed $100 then cleared, no checkout; the unsent request goes out at $100', async () => {
    const r = await create('2027-01-22', 20);
    const token = await manageToken(r.id);
    expect((await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${token}` })).json().data).toMatchObject({ depositAmountUsd: 200 });
    const down = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: r.version, pax: 10 } });
    expect(down.statusCode, down.body).toBe(200);
    expect(down.json().data).toMatchObject({ requiresAdditionalDeposit: false, pax: 10, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100 });
    expect(await openRequest(r.id)).toHaveLength(0);
    const gone = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: down.json().data.version, pax: 8 } });
    expect(gone.json().data).toMatchObject({ requiresAdditionalDeposit: false, pax: 8, depositStatus: 'NA', depositAmountUsd: 0 });
    // $200 request closed, re-sent at $100, then closed as no longer required (none re-sent for $0).
    expect((await depositMails(r.id)).map((m) => m.lastError)).toEqual(['Cancelled: deposit amount changed', 'Cancelled: deposit no longer required']);
  });

  it('lowering an unpaid owed amount before the outbox sends: the old-amount request mail is closed and re-sent with the new amount (staff and guest)', async () => {
    const amountChanged = { status: 'DONE', lastError: 'Cancelled: deposit amount changed' };
    const resent = (mails: Array<{ status: string; requestKey: string; payloadJson: unknown }>) => {
      const fresh = mails.filter((m) => m.status === 'PENDING');
      expect(fresh).toHaveLength(1);
      expect(fresh[0]!.requestKey).toMatch(/^deposit-request:.*:resend:/);
      expect(htmlOf(fresh[0]!)).toContain('$100');
      expect(htmlOf(fresh[0]!)).not.toContain('$200');
    };
    const staff = await create('2027-01-25', 20);
    const [staffMail] = await depositMails(staff.id);
    expect(staffMail).toMatchObject({ status: 'PENDING' });
    expect((staffMail!.payloadJson as { html: string }).html).toContain('$200');
    const staffDown = await call('PATCH', `/${staff.id}`, { version: staff.version, pax: 10, allowOverbooking: false });
    expect(staffDown.json().data).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100 });
    const staffMails = await depositMails(staff.id);
    expect(staffMails).toContainEqual(expect.objectContaining({ id: staffMail!.id, ...amountChanged }));
    resent(staffMails);

    const guest = await create('2027-01-26', 20);
    const token = await manageToken(guest.id);
    const guestDown = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: guest.version, pax: 10 } });
    expect(guestDown.json().data).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100 });
    const guestMails = await depositMails(guest.id);
    expect(guestMails).toContainEqual(expect.objectContaining(amountChanged));
    resent(guestMails);

    // The first request already went out: a decrease sends no new deposit mail.
    const sent = await create('2027-01-27', 20);
    await h.db.update(outboxJobs).set({ status: 'DONE' }).where(eq(outboxJobs.reservationId, sent.id));
    await call('PATCH', `/${sent.id}`, { version: sent.version, pax: 10, allowOverbooking: false });
    expect(await depositMails(sent.id)).toHaveLength(1);
  });

  it('refused hold (AUTH_FAILED) lowered while its notice is unsent: the notice is re-sent with the new amount', async () => {
    const r = await create('2027-01-27', 20, '19:00');
    await h.db.update(reservations).set({ depositStatus: 'AUTH_FAILED', depositDueAt: null }).where(eq(reservations.id, r.id));
    // Nothing reached the guest yet: the create-time request was closed, the refused-hold notice is still queued.
    await h.db.update(outboxJobs).set({ status: 'DONE', lastError: 'Cancelled: deposit amount changed' }).where(eq(outboxJobs.reservationId, r.id));
    await h.db.insert(outboxJobs).values({
      jobType: 'EMAIL_SEND', reservationId: r.id, requestKey: `auth-failed-unsent:${r.id}`,
      payloadJson: { to: 'x@example.com', subject: 's', html: '$200', systemTemplateCode: 'DEPOSIT_AUTH_FAILED' },
    });
    const down = await call('PATCH', `/${r.id}`, { version: r.version, pax: 10, allowOverbooking: false });
    expect(down.json().data).toMatchObject({ depositStatus: 'AUTH_FAILED', depositAmountUsd: 100 });
    const notices = await mailsOf(r.id, 'DEPOSIT_AUTH_FAILED');
    expect(notices.find((m) => m.requestKey === `auth-failed-unsent:${r.id}`)).toMatchObject({ status: 'DONE', lastError: 'Cancelled: deposit amount changed' });
    const fresh = notices.filter((m) => m.status === 'PENDING');
    expect(fresh).toHaveLength(1);
    expect(htmlOf(fresh[0]!)).toContain('$100');
  });

  it('staff overbooks an owed reservation above the branch max (40 -> 50): the guest can pay it and 50 applies', async () => {
    const { maxPax } = (await h.db.select({ maxPax: branches.maxPax }).from(branches).where(eq(branches.id, jongno)))[0]!;
    await h.db.update(branches).set({ maxPax: 40 }).where(eq(branches.id, jongno));
    try {
      const r = await create('2027-01-11', 10, '20:30');
      const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 50, allowOverbooking: true, reason: 'big group' });
      expect(up.statusCode, up.body).toBe(200);
      expect(up.json().data.pendingPaxChange).toMatchObject({ pax: 50, depositAmountUsd: 500 });
      const token = await manageToken(r.id);
      const pay = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.json().data.version, pax: 50 } });
      expect(pay.statusCode, pay.body).toBe(200);
      expect(pay.json().data).toMatchObject({ requiresAdditionalDeposit: true, newDepositAmountUsd: 500 });
      const [order] = await openRequest(r.id);
      const done = await h.app.inject({
        method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId: order!.orderId },
      });
      expect(done.statusCode, done.body).toBe(200);
      expect(await row(r.id)).toMatchObject({ pax: 50, depositAmount: '500.00' });
    } finally {
      await h.db.update(branches).set({ maxPax }).where(eq(branches.id, jongno));
    }
  });

  it('owed rows the deadline does not cancel (imported, never mailed): request wording says nothing about auto-cancel', async () => {
    const r = await create('2027-01-21', 10);
    await h.db.update(reservations).set({ guestEmail: '', privateNotes: LEGACY_PRIVATE_NOTE_MARKER }).where(eq(reservations.id, r.id));
    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false });
    expect(up.json().data).toMatchObject({ pax: 10, pendingPaxChange: { pax: 20, cancelsIfUnpaid: false } });
    const alert = (await staffAlerts(r.id)).find((a) => (a.payloadJson as { text: string }).text.includes('인원 10→20명 변경 요청'));
    expect((alert!.payloadJson as { text: string }).text).not.toContain('자동 취소');
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, r.id));
    expect(logs.find((l) => String(l.details).includes('변경 요청'))!.details).not.toContain('자동 취소');
    const page = (await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${await manageToken(r.id)}` })).json().data;
    expect(page.staffPaxRequest).toMatchObject({ pax: 20, cancelsIfUnpaid: false });
  });

  it('owed row past its deadline: a staff headcount raise within 2 hours of the visit applies at once (no 2-hour block)', async () => {
    const r = await create('2026-12-24', 10, '20:30');
    h.clock.set(kst('2026-12-24T19:15:00'));
    try {
      const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false });
      expect(up.statusCode, up.body).toBe(200);
      expect(up.json().data).toMatchObject({ pax: 20, depositAmountUsd: 200, pendingPaxChange: null });
    } finally {
      h.clock.set(NOW);
    }
  });

  it.each([['no deposit (8 -> 12)', 8, 12, 100, '2027-01-08'], ['unpaid deposit (9 -> 20)', 9, 20, 200, '2027-01-09']] as const)(
    'guest checkout for a staff request fails (%s): the request stays open, the mail link pays it again, the new size applies and staff are told',
    async (_, from, to, usd, date) => {
      const r = await create(date, from, '20:30'); // within the PayPal window
      const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: to, allowOverbooking: false })).json().data;
      const due = up.pendingPaxChange.expiresAt;
      const token = await manageToken(r.id);
      const ip = `10.9.0.${from}`; // own rate-limit bucket (manage endpoints limit per IP)
      const pay = async (declined = false) => {
        const res = await h.app.inject({ remoteAddress: ip, method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.version, pax: to } });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().data).toMatchObject({ requiresAdditionalDeposit: true, newDepositAmountUsd: usd, paymentExpiresAt: due });
        const [order] = await openRequest(r.id);
        if (declined) h.payment.failNext = new ExternalProviderError('card_declined', 422, true);
        return h.app.inject({
          remoteAddress: ip, method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId: order!.orderId },
        });
      };
      const failed = await pay(true);
      expect([failed.statusCode, failed.json().error.code]).toEqual([422, 'PAYMENT_AUTHORIZATION_FAILED']);
      // Still open with its own deadline: manage page and console show it.
      const page = (await h.app.inject({ remoteAddress: ip, method: 'GET', url: `/api/v1/public/manage/${token}` })).json().data;
      expect(page.staffPaxRequest).toMatchObject({ pax: to, newDepositAmountUsd: usd, expiresAt: due });
      const detail = (await h.app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${r.id}`, headers: { cookie } })).json().data;
      expect(detail.pendingPaxChange).toMatchObject({ pax: to, depositAmountUsd: usd, expiresAt: due });

      const done = await pay();
      expect(done.statusCode, done.body).toBe(200);
      expect(await row(r.id)).toMatchObject({ pax: to, depositAmount: `${usd}.00` });
      expect((await jobs(r.id)).some((j) => j.jobType === 'TELEGRAM_SEND' && (j.payloadJson as { text: string }).text.includes('예약 변경'))).toBe(true);
      expect(await openRequest(r.id)).toHaveLength(0);
    },
  );

  it('a voided (amount mismatch) checkout reopens the staff request once; a late PayPal hold on a declined one is released and leaves the request open', async () => {
    const r = await create('2027-01-07', 8, '20:30');
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 12, allowOverbooking: false })).json().data;
    const token = await manageToken(r.id);
    const ip = '10.9.1.1';
    const checkout = async () => {
      const res = await h.app.inject({ remoteAddress: ip, method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: up.version, pax: 12 } });
      expect(res.statusCode, res.body).toBe(200);
      return (await openRequest(r.id))[0]!.orderId!;
    };
    const authorize = (orderId: string) =>
      h.app.inject({ remoteAddress: ip, method: 'POST', url: `/api/v1/public/manage/${token}/payment/authorize-additional`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId } });
    const payRows = async () => h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, r.id));

    const mismatched = await checkout();
    h.payment.orders.get(mismatched)!.amountUsd = 1;
    const bad = await authorize(mismatched);
    expect([bad.statusCode, bad.json().error.code]).toEqual([422, 'PAYMENT_AUTHORIZATION_FAILED']);
    expect((await payRows()).find((p) => p.orderId === mismatched)!.status).toBe('VOID_PENDING');
    expect(await openRequest(r.id)).toEqual([expect.objectContaining({ orderId: null, authorizedAmount: '100.00', rawPayload: { requestedBy: 'STAFF' } })]);

    const declined = await checkout();
    h.payment.failNext = new ExternalProviderError('card_declined', 422, true);
    expect((await authorize(declined)).statusCode).toBe(422);
    // The provider reports a hold on the declined order after all: released, never applied.
    const late = await h.app.inject({
      method: 'POST', url: '/api/v1/webhooks/paypal',
      payload: { id: `WH-${randomUUID()}`, event_type: 'PAYMENT.AUTHORIZATION.CREATED', resource: { id: `AUTH-LATE-${r.id}`, supplementary_data: { related_ids: { order_id: declined } } } },
    });
    expect(late.json()).toMatchObject({ processed: true });
    expect((await payRows()).find((p) => p.orderId === declined)!.status).toBe('VOID_PENDING');
    expect((await row(r.id)).pax).toBe(8);
    expect(await openRequest(r.id)).toHaveLength(1);

    const done = await authorize(await checkout());
    expect(done.statusCode, done.body).toBe(200);
    expect(await row(r.id)).toMatchObject({ pax: 12, depositAmount: '100.00' });
    expect(await openRequest(r.id)).toHaveLength(0);
  });

  it('paying a staff pax request charges the mailed amount even if the tiers changed since', async () => {
    const r = await create('2027-01-14', 8, '19:00'); // within the PayPal window
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 12, allowOverbooking: false })).json().data;
    expect(up.pendingPaxChange).toMatchObject({ pax: 12, depositAmountUsd: 100 });
    await h.db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS.map((t) => (t.minPax === 9 ? { ...t, amountUsd: 150 } : t)) });
    try {
      const pay = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${await manageToken(r.id)}`, payload: { version: up.version, pax: 12 } });
      expect(pay.statusCode, pay.body).toBe(200);
      expect(pay.json().data).toMatchObject({ requiresAdditionalDeposit: true, newDepositAmountUsd: 100 });
    } finally {
      await h.db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });
    }
  });
});
