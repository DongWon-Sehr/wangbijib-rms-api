// Staff-made 9+ reservations owe the deposit (payment-and-deposit-policy.md 3.6): DEPOSIT_PENDING + the deposit payment
// request mail on create / growth from 8 or fewer, staff alert when it cannot be mailed, kept on branch transfer.
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { branches, mailTemplates, outboxJobs, reservationPayments, reservations, telegramChannels } from '../../infra/db/schema/index.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { seedMailTemplates } from '../../infra/db/seed-mail-templates.js';
import { createPaymentOutboxHandler } from '../payments/outbox-handler.js';
import { holdSavedCardsJob } from '../payments/jobs.js';
import { sendLegacyDepositRemindersJob } from '../notifications/visit-reminder.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

let h: Harness;
let cookie: string;
let jongno: string;
let central: string;
let cfg: NotificationRuntimeConfig;

beforeAll(async () => {
  h = await startHarness(); // 2026-12-24 09:00 KST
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
const jobs = (reservationId: string) => h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, reservationId));
const depositMails = async (reservationId: string) =>
  (await jobs(reservationId)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_REQUESTED');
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

  it('grown from 8 to 9+ by staff: deadline = edit + 1 hour; further edits do not mail again', async () => {
    const r = await create('2027-01-22', 8);
    h.clock.set(kst('2026-12-24T15:00:00'));
    const up = await call('PATCH', `/${r.id}`, { version: r.version, pax: 12, allowOverbooking: false });
    expect(up.json().data).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100, depositDueAt: kst('2026-12-24T16:00:00') });
    expect(await depositMails(r.id)).toHaveLength(1);
    const again = await call('PATCH', `/${r.id}`, { version: up.json().data.version, pax: 14, allowOverbooking: false });
    expect(again.json().data.depositDueAt).toBe(kst('2026-12-24T16:00:00'));
    expect(await depositMails(r.id)).toHaveLength(1);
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

  it('no email: no mail, branch + HQ told to pass the link on; still auto-cancelled at the deadline', async () => {
    // Staff create needs an email; an older row without one can still grow to 9+.
    const noEmail = await create('2027-01-25', 8);
    await h.db.update(reservations).set({ guestEmail: '' }).where(eq(reservations.id, noEmail.id));
    await call('PATCH', `/${noEmail.id}`, { version: noEmail.version, pax: 10, allowOverbooking: false });
    expect(await depositMails(noEmail.id)).toHaveLength(0);
    const alerts = await staffAlerts(noEmail.id);
    expect(alerts.map((a) => (a.payloadJson as { targetType: string }).targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect((alerts[0]!.payloadJson as { text: string }).text).toContain(
      '직원 연락 필요: 고객 이메일이 없어 결제 안내 메일을 보내지 못했습니다. 12/24 10:00까지 결제 링크를 전달해 주세요(미결제 시 자동 취소).',
    );
    h.clock.set(kst('2026-12-24T10:00:00'));
    await holdSavedCardsJob(h.db, h.clock, h.payment, cfg);
    expect((await status(noEmail.id)).status).toBe('CANCELLED');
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

  it('9 -> 8 -> 9: the second request gets its own mail and deadline', async () => {
    const r = await create('2027-01-27', 9);
    const down = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 8, allowOverbooking: false })).json().data;
    expect(down).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0, depositDueAt: null });
    h.clock.set(kst('2026-12-24T12:00:00'));
    const up = (await call('PATCH', `/${r.id}`, { version: down.version, pax: 9, allowOverbooking: false })).json().data;
    expect(up).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositDueAt: kst('2026-12-24T13:00:00') });
    const mails = await depositMails(r.id);
    expect(mails).toHaveLength(2);
    expect(mails.map((m) => m.requestKey)).toContain(`deposit-request:${r.id}:${Date.parse(kst('2026-12-24T13:00:00'))}`);
    h.clock.set(NOW);
  });

  it('staff pax edit while pending: amount follows the party (19 -> 20), deadline and mail unchanged; down to 8 drops the request', async () => {
    const r = await create('2027-01-29', 19);
    expect(r.depositAmountUsd).toBe(100);
    const up = (await call('PATCH', `/${r.id}`, { version: r.version, pax: 20, allowOverbooking: false })).json().data;
    expect(up).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 200, depositDueAt: r.depositDueAt });
    const back = (await call('PATCH', `/${r.id}`, { version: up.version, pax: 12, allowOverbooking: false })).json().data;
    expect(back).toMatchObject({ depositAmountUsd: 100, depositDueAt: r.depositDueAt });
    expect(await depositMails(r.id)).toHaveLength(1);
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

  // api 1.4.0 = release 1: prod keeps the pre-1.4.0 mail code and old outbox keys until release 2 renames them.
  it('release 1: the template row still under LEGACY_DEPOSIT_PENDING is used once, never seeded twice, listed as DEPOSIT_REQUESTED', async () => {
    await h.db.update(mailTemplates).set({ systemCode: 'LEGACY_DEPOSIT_PENDING' }).where(eq(mailTemplates.systemCode, 'DEPOSIT_REQUESTED'));
    try {
      expect(await seedMailTemplates(h.db, { includeStaff: false })).toBe(0);
      const rows = await h.db.select().from(mailTemplates).where(inArray(mailTemplates.systemCode, ['DEPOSIT_REQUESTED', 'LEGACY_DEPOSIT_PENDING']));
      expect(rows.map((r) => r.systemCode)).toEqual(['LEGACY_DEPOSIT_PENDING']);
      const list = await h.app.inject({ method: 'GET', url: '/api/v1/admin/system-mail-templates', headers: { cookie } });
      expect((list.json().data as { code: string }[]).map((t) => t.code)).toContain('DEPOSIT_REQUESTED');
      const r = await create('2027-03-10', 11);
      expect(r.depositStatus).toBe('DEPOSIT_PENDING');
      const mails = await depositMails(r.id);
      expect(mails.map((m) => m.requestKey)).toEqual([`deposit-request:${r.id}:${Date.parse(r.depositDueAt!)}`]);
      expect(await staffAlerts(r.id)).toHaveLength(0);
    } finally {
      await h.db.update(mailTemplates).set({ systemCode: 'DEPOSIT_REQUESTED' }).where(eq(mailTemplates.systemCode, 'LEGACY_DEPOSIT_PENDING'));
    }
  });

  it('release 1: a pending pre-1.4.0 staff request mail (legacy-deposit-pending:<id>:<ms>) is still dropped when the party goes to 8', async () => {
    const r = await create('2027-03-12', 10);
    const dueMs = Date.parse(r.depositDueAt!);
    // As queued by a 1.3.0 container: old prefix, still PENDING.
    await h.db.update(outboxJobs).set({ requestKey: `legacy-deposit-pending:${r.id}:${dueMs}`, status: 'PENDING' }).where(eq(outboxJobs.requestKey, `deposit-request:${r.id}:${dueMs}`));
    const down = await call('PATCH', `/${r.id}`, { version: r.version, pax: 8, allowOverbooking: false });
    expect(down.statusCode, down.body).toBe(200);
    const [old] = await h.db.select().from(outboxJobs).where(eq(outboxJobs.requestKey, `legacy-deposit-pending:${r.id}:${dueMs}`));
    expect(old).toMatchObject({ status: 'DONE', lastError: 'Cancelled: deposit no longer required' });
    expect(await depositMails(r.id)).toHaveLength(1);
  });
});
