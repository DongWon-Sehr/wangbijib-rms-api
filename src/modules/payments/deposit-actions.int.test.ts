import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  adminUsers,
  branchOperatingHours,
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  slotDefaults,
  telegramChannels,
  telegramLogs,
} from '../../infra/db/schema/index.js';
import { createAdminSession } from '../auth/session.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';

describe('Admin deposit actions: void / capture / refund / transfer (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let paypal: FakePaymentAdapter;
  const telegram = new FakeTelegramAdapter();
  let adminCookie: string;
  let branchId: string;
  let otherBranchId: string;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);

    const [b1, b2] = await db
      .insert(branches)
      .values([
        {
          slug: 'central',
          nameI18n: { en: 'Central', ko: '왕비집 중앙점' },
          address: 'Seoul',
          maxPax: 40,
          telegramChatId: '-100central',
        },
        {
          slug: 'jongno',
          nameI18n: { en: 'Jongno', ko: '왕비집 종로점' },
          address: 'Seoul',
          maxPax: 40,
          telegramChatId: '-100jongno',
        },
      ])
      .returning();
    branchId = b1!.id;
    otherBranchId = b2!.id;
    for (const id of [branchId, otherBranchId]) {
      for (let dow = 0; dow <= 6; dow++) {
        await db.insert(branchOperatingHours).values({
          branchId: id,
          dayOfWeek: dow,
          isClosed: false,
          openTime: '11:30:00',
          closeTime: '22:00:00',
        });
      }
      await db.insert(slotDefaults).values({ branchId: id, slotTime: '18:00:00', capacity: 20 });
    }
    await db.insert(telegramChannels).values([
      { code: 'HQ', chatId: '-100hq' },
      { code: 'ALERT', chatId: '-100alert' },
    ]);

    // 2026-12-05 10:00 KST
    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    paypal = new FakePaymentAdapter();
    const env = loadEnv({
      ...fixtureEnvSource,
      NODE_ENV: 'test',
      DATABASE_URL: uri,
      CONSOLE_ORIGIN,
      SESSION_COOKIE_NAME: COOKIE_NAME,
    });
    app = await buildApp({
      env,
      db,
      checkDb: async () => true,
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram,
        payment: paypal,
      },
      logger: false,
    });

    const [admin] = await db
      .insert(adminUsers)
      .values({ email: 'admin@w.com', name: 'Admin', role: 'ADMIN', approvalStatus: 'APPROVED' })
      .returning();
    const { rawToken } = await createAdminSession(db, { userId: admin!.id, now: clock.now() });
    adminCookie = `${COOKIE_NAME}=${rawToken}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  const headers = (extra: Record<string, string> = {}) => ({
    cookie: adminCookie,
    origin: CONSOLE_ORIGIN,
    ...extra,
  });

  async function seedDeposit(
    reservedDate: string,
    opts: { amount?: number; expiresAt?: Date; slotTime?: string } = {},
  ) {
    seq += 1;
    const slotTime = opts.slotTime ?? '18:00:00';
    const amount = (opts.amount ?? 200).toFixed(2);
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-DEP${String(seq).padStart(3, '0')}`,
        branchId,
        reservedDate,
        slotTime,
        reservedAt: new Date(`${reservedDate}T${slotTime}+09:00`),
        pax: 25,
        guestName: 'Deposit Guest',
        guestEmail: `guest${seq}@example.com`,
        guestPhone: '+14155550100',
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus: 'AUTHORIZED',
        depositAmount: amount,
      })
      .returning();
    const [p] = await db
      .insert(reservationPayments)
      .values({
        reservationId: r!.id,
        orderId: `ORD-${seq}`,
        authorizationId: `AUTH-${seq}`,
        authorizedAmount: amount,
        status: 'AUTHORIZED',
        authorizedAt: clock.now(),
        expiresAt: opts.expiresAt ?? new Date(clock.now().getTime() + 29 * 86_400_000),
      })
      .returning();
    return { id: r!.id, paymentId: p!.id, authorizationId: `AUTH-${seq}` };
  }

  const changeStatus = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: headers(),
      payload: { version: 1, ...payload },
    });

  const payment = async (id: string) =>
    (await db.select().from(reservationPayments).where(eq(reservationPayments.id, id)))[0]!;
  const reservation = async (id: string) =>
    (await db.select().from(reservations).where(eq(reservations.id, id)))[0]!;
  const jobs = async (reservationId: string) =>
    db
      .select()
      .from(outboxJobs)
      .where(eq(outboxJobs.reservationId, reservationId))
      .orderBy(outboxJobs.createdAt);
  const mails = async (reservationId: string) =>
    (await jobs(reservationId))
      .filter((j) => j.jobType === 'EMAIL_SEND')
      .map((j) => (j.payloadJson as { systemTemplateCode: string }).systemTemplateCode);
  const depositTelegrams = async (reservationId: string) =>
    (await jobs(reservationId))
      .filter((j) => j.jobType === 'TELEGRAM_SEND')
      .map((j) => j.payloadJson as { targetType: string; text: string })
      // Deposit results: "[지점] 이벤트 / 예약금…" or a deposit-only title; plain status messages have neither.
      .filter((p) => / \/ |\] (예약금|가승인)/.test(p.text.split('\n')[0]!));

  it('admin cancel at D-3+ defaults to VOID: payment voided, DEPOSIT_VOIDED after the void', async () => {
    const r = await seedDeposit('2026-12-10');
    const res = await changeStatus(r.id, { status: 'CANCELLED' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('CANCELLED');
    expect(res.json().data.depositProcessing).toBe('COMPLETED');
    expect(paypal.voidedIds).toContain(r.authorizationId);
    expect((await payment(r.paymentId)).status).toBe('VOIDED');
    expect((await reservation(r.id)).depositStatus).toBe('VOIDED');

    const all = await jobs(r.id);
    const voidJob = all.find((j) => j.jobType === 'PAYMENT_VOID')!;
    expect(voidJob).toMatchObject({ status: 'DONE', requestKey: `void:${r.paymentId}` });
    const cancelMail = all.find(
      (j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'BOOKING_CANCELLED',
    )!;
    expect((cancelMail.payloadJson as { html: string }).html).not.toMatch(/released|charged/);
    // The void result follows the provider's success as its own mail, once.
    expect(await mails(r.id)).toEqual(['BOOKING_CANCELLED', 'DEPOSIT_VOIDED']);

    const [log] = await db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.action, 'PAYMENT_VOID'), eq(activityLogs.targetId, r.paymentId)));
    expect(log).toBeTruthy();
  });

  it('admin cancel at D-2 defaults to CAPTURE_50 (LATE_CANCEL_50) and sends DEPOSIT_CAPTURED + deposit telegram', async () => {
    const r = await seedDeposit('2026-12-07');
    const res = await changeStatus(r.id, { status: 'CANCELLED' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.depositProcessing).toBe('COMPLETED');
    expect(paypal.capturedIds).toContainEqual({ authorizationId: r.authorizationId, amountUsd: 100 });
    const p = await payment(r.paymentId);
    expect(p).toMatchObject({ status: 'CAPTURED', penaltyRate: 50, captureReason: 'LATE_CANCEL_50' });
    expect(Number(p.capturedAmount)).toBe(100);
    expect(p.providerFee).not.toBeNull();
    expect((await reservation(r.id)).depositStatus).toBe('CAPTURED');

    const captureJob = (await jobs(r.id)).find((j) => j.jobType === 'PAYMENT_CAPTURE')!;
    expect(captureJob.requestKey).toBe(`capture:${r.paymentId}`);
    // BOOKING_CANCELLED commits with the status change (transactional outbox); DEPOSIT_CAPTURED follows PayPal.
    expect(await mails(r.id)).toEqual(['BOOKING_CANCELLED', 'DEPOSIT_CAPTURED']);
    const tg = await depositTelegrams(r.id);
    expect(tg.map((t) => t.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(tg[0]!.text).toContain('] 예약 취소 / 예약금 50% 매입');
    expect(tg[0]!.text).toContain('- 예약금: 부분 매입 ($200.00 중 $100.00)');
    const [log] = await db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.action, 'PAYMENT_CAPTURE'), eq(activityLogs.targetId, r.paymentId)));
    expect(log).toBeTruthy();
  });

  it('explicit depositAction inside the penalty window needs a reason and records ADMIN_MANUAL', async () => {
    const r = await seedDeposit('2026-12-07');
    const noReason = await changeStatus(r.id, { status: 'CANCELLED', depositAction: 'CAPTURE_100' });
    expect(noReason.statusCode).toBe(400);
    expect((await reservation(r.id)).status).toBe('CONFIRMED');
    expect(await jobs(r.id)).toHaveLength(0);

    const ok = await changeStatus(r.id, {
      status: 'CANCELLED',
      depositAction: 'CAPTURE_100',
      reason: 'Repeated late change requests',
    });
    expect(ok.statusCode).toBe(200);
    expect(await payment(r.paymentId)).toMatchObject({
      status: 'CAPTURED',
      penaltyRate: 100,
      captureReason: 'ADMIN_MANUAL',
    });
  });

  it('NO_SHOW always captures 100%, then refund 50% end-to-end with Idempotency-Key', async () => {
    const r = await seedDeposit('2026-12-04');
    const wrong = await changeStatus(r.id, { status: 'NO_SHOW', depositAction: 'VOID' });
    expect(wrong.statusCode).toBe(400);

    const ns = await changeStatus(r.id, { status: 'NO_SHOW', reason: 'No contact' });
    expect(ns.statusCode).toBe(200);
    expect(ns.json().data.depositProcessing).toBe('COMPLETED');
    expect(await payment(r.paymentId)).toMatchObject({
      status: 'CAPTURED',
      penaltyRate: 100,
      captureReason: 'NO_SHOW',
    });

    const noKey = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/deposit/refund`,
      headers: headers(),
      payload: { refundRate: 50, reason: 'Partial goodwill refund' },
    });
    expect(noKey.statusCode).toBe(400);

    const key = randomUUID();
    const refund = () =>
      app.inject({
        method: 'POST',
        url: `/api/v1/admin/reservations/${r.id}/deposit/refund`,
        headers: headers({ 'idempotency-key': key }),
        payload: { refundRate: 50, reason: 'Partial goodwill refund' },
      });
    const first = await refund();
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ refundAmountUsd: 100, depositProcessing: 'COMPLETED' });
    const refundsAfterFirst = paypal.refundedIds.length;
    const replay = await refund();
    expect(replay.json()).toEqual(first.json());
    expect(paypal.refundedIds.length).toBe(refundsAfterFirst);

    const p = await payment(r.paymentId);
    expect(p.status).toBe('PARTIALLY_REFUNDED');
    expect(Number(p.refundedAmount)).toBe(100);
    expect(p.refundedFee).toBe('4.40'); // fake: 4.4% of $100 back, fixed fee kept
    expect((await reservation(r.id)).depositStatus).toBe('PARTIALLY_REFUNDED');

    // New key on an already refunded deposit -> 409 ALREADY_PROCESSED
    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/deposit/refund`,
      headers: headers({ 'idempotency-key': randomUUID() }),
      payload: { refundRate: 50, reason: 'Partial goodwill refund' },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details.reason).toBe('ALREADY_PROCESSED');

    // DEPOSIT_REFUNDED mail + branch and 통합 예약알림 (HQ); no 시스템알림 (ALERT) copy.
    expect(await mails(r.id)).toContain('DEPOSIT_REFUNDED');
    const refundTg = (await depositTelegrams(r.id)).filter((t) => t.text.includes('환불'));
    expect(refundTg.map((t) => t.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    const alerts = await db
      .select()
      .from(telegramLogs)
      .where(and(eq(telegramLogs.targetType, 'ALERT'), eq(telegramLogs.eventType, 'DEPOSIT_REFUNDED')));
    expect(alerts).toHaveLength(0);
  });

  it('PayPal failure keeps the cancel and returns RETRYING; payment stays AUTHORIZED for retry', async () => {
    const r = await seedDeposit('2026-12-10');
    paypal.failNext = new Error('PayPal upstream timeout');
    const res = await changeStatus(r.id, { status: 'CANCELLED' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('CANCELLED');
    expect(res.json().data.depositProcessing).toBe('RETRYING');
    expect((await payment(r.paymentId)).status).toBe('AUTHORIZED');
    const voidJob = (await jobs(r.id)).find((j) => j.jobType === 'PAYMENT_VOID')!;
    expect(voidJob.status).toBe('PENDING');
    expect(voidJob.lastError).toContain('timeout');
    // No DEPOSIT_VOIDED until the void succeeds.
    expect(await mails(r.id)).toEqual(['BOOKING_CANCELLED']);
  });

  it('capture refused by PayPal with 422: card refusal -> CAPTURE_DECLINED, other 422 stays for staff', async () => {
    const r = await seedDeposit('2026-12-04');
    paypal.failNext = new ExternalProviderError('PayPal 422: {"details":[{"issue":"INSTRUMENT_DECLINED"}]}', 422, true);
    expect((await changeStatus(r.id, { status: 'NO_SHOW' })).statusCode).toBe(200);
    expect((await payment(r.paymentId)).status).toBe('CAPTURE_DECLINED');
    expect((await reservation(r.id)).depositStatus).toBe('CAPTURE_DECLINED');

    const other = await seedDeposit('2026-12-04');
    paypal.failNext = new ExternalProviderError('PayPal 422: {"details":[{"issue":"SOMETHING_ELSE"}]}', 422, true);
    await changeStatus(other.id, { status: 'NO_SHOW' });
    expect((await payment(other.paymentId)).status).toBe('AUTHORIZED');
    expect((await jobs(other.id)).find((j) => j.jobType === 'PAYMENT_CAPTURE')!.status).toBe('DEAD');
  });

  it('capture declined -> CAPTURE_DECLINED, audit + branch/HQ message (not ALERT), no DEPOSIT_CAPTURED mail', async () => {
    const r = await seedDeposit('2026-12-04');
    paypal.declineNextCapture = true;
    const res = await changeStatus(r.id, { status: 'NO_SHOW' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.depositProcessing).toBe('RETRYING');
    expect((await payment(r.paymentId)).status).toBe('CAPTURE_DECLINED');
    expect((await reservation(r.id)).depositStatus).toBe('CAPTURE_DECLINED');
    expect(await mails(r.id)).not.toContain('DEPOSIT_CAPTURED');
    const [log] = await db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.action, 'PAYMENT_CAPTURE_DECLINED'), eq(activityLogs.targetId, r.paymentId)));
    expect(log).toBeTruthy();
    const declined = (await jobs(r.id))
      .filter((j) => j.jobType === 'TELEGRAM_SEND')
      .map((j) => j.payloadJson as { targetType: string; eventType: string; text: string })
      .filter((p) => p.eventType === 'CAPTURE_DECLINED');
    expect(declined.map((p) => p.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(declined[0]!.text.split('\n')[0]).toContain('예약금 매입 거절');
    expect(declined[0]!.text).toContain('재청구할 수 없습니다');
    const alerts = await db
      .select()
      .from(telegramLogs)
      .where(and(eq(telegramLogs.targetType, 'ALERT'), eq(telegramLogs.eventType, 'CAPTURE_DECLINED')));
    expect(alerts).toHaveLength(0);
    expect(await mails(r.id)).not.toContain('CAPTURE_DECLINED');
  });

  it('visit void via /deposit/void sends DEPOSIT_VOIDED; repeat with new key is 409 ALREADY_PROCESSED', async () => {
    const r = await seedDeposit('2026-12-05', { slotTime: '12:00:00' });
    const noKey = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/deposit/void`,
      headers: headers(),
      payload: { reason: 'Visited' },
    });
    expect(noKey.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/deposit/void`,
      headers: headers({ 'idempotency-key': randomUUID() }),
      payload: { reason: 'Visited' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.depositProcessing).toBe('COMPLETED');
    expect((await reservation(r.id)).status).toBe('CONFIRMED');
    expect(await mails(r.id)).toEqual(['DEPOSIT_VOIDED']);
    expect((await depositTelegrams(r.id)).map((t) => t.targetType).sort()).toEqual(['BRANCH', 'HQ']);

    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/deposit/void`,
      headers: headers({ 'idempotency-key': randomUUID() }),
      payload: { reason: 'Visited' },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details.reason).toBe('ALREADY_PROCESSED');
  });

  it('transfer moves the active hold to the new reservation and expires pending INCREMENTAL orders', async () => {
    const r = await seedDeposit('2026-12-10');
    const [pending] = await db
      .insert(reservationPayments)
      .values({
        reservationId: r.id,
        paymentKind: 'INCREMENTAL',
        orderId: `ORD-INC-${r.id.slice(0, 8)}`,
        authorizedAmount: '300.00',
        status: 'CREATED',
        pendingExpiresAt: new Date(clock.now().getTime() + 10 * 60_000),
      })
      .returning();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/transfer`,
      headers: headers({ 'idempotency-key': randomUUID() }),
      payload: { version: 1, targetBranchId: otherBranchId, reason: 'Move to Jongno branch' },
    });
    expect(res.statusCode).toBe(201);
    const newId = res.json().data.id as string;
    const moved = await payment(r.paymentId);
    expect(moved).toMatchObject({ reservationId: newId, status: 'AUTHORIZED', authorizationId: r.authorizationId });
    expect((await payment(pending!.id)).status).toBe('EXPIRED');
    expect((await reservation(r.id)).depositStatus).toBe('TRANSFERRED');
    expect(await reservation(newId)).toMatchObject({ depositStatus: 'AUTHORIZED', depositAmount: '200.00' });
    expect(paypal.voidedIds).not.toContain(r.authorizationId);
    expect(res.json().data.payments).toHaveLength(1);
  });

  it('admin date change / transfer beyond authorization validity -> 409 REAUTHORIZATION_REQUIRED', async () => {
    // Hold expires 2026-12-12 12:00 KST; 12-10 + 2d 04:00 KST is fine, 12-11 is not.
    const r = await seedDeposit('2026-12-08', { expiresAt: new Date('2026-12-12T03:00:00Z') });
    const patch = (reservedDate: string, version: number) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${r.id}`,
        headers: headers(),
        payload: { version, reservedDate },
      });
    const tooLate = await patch('2026-12-11', 1);
    expect(tooLate.statusCode).toBe(409);
    expect(tooLate.json().error.code).toBe('REAUTHORIZATION_REQUIRED');
    expect((await patch('2026-12-10', 1)).statusCode).toBe(200);

    const transfer = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${r.id}/transfer`,
      headers: headers({ 'idempotency-key': randomUUID() }),
      payload: {
        version: 2,
        targetBranchId: otherBranchId,
        reservedDate: '2026-12-11',
        reason: 'Move and postpone',
      },
    });
    expect(transfer.statusCode).toBe(409);
    expect(transfer.json().error.code).toBe('REAUTHORIZATION_REQUIRED');
  });

  it('late approval after the payment TTL -> 409 PAYMENT_TTL_EXPIRED before PayPal authorize: no hold, void or mail', async () => {
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-LATE01',
        branchId,
        reservedDate: '2026-12-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2026-12-10T09:00:00Z'),
        pax: 12,
        guestName: 'Late Guest',
        guestEmail: 'late@example.com',
        guestPhone: '+14155550101',
        guestCountryCode: 'US',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: new Date(clock.now().getTime() - 60_000),
      })
      .returning();
    const [p] = await db
      .insert(reservationPayments)
      .values({ reservationId: r!.id, orderId: 'ORD-LATE', authorizedAmount: '100.00', status: 'CREATED' })
      .returning();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations/WBJ-LATE01/payment/authorize',
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: 'ORD-LATE' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
    expect(paypal.authorizedOrderIds).not.toContain('ORD-LATE');
    expect(await payment(p!.id)).toMatchObject({ status: 'EXPIRED', authorizationId: null });
    expect(await reservation(r!.id)).toMatchObject({ status: 'EXPIRED', depositStatus: 'EXPIRED' });
    expect(await mails(r!.id)).toEqual([]);
    expect((await jobs(r!.id)).filter((j) => j.jobType === 'PAYMENT_VOID')).toHaveLength(0);
  });

  it('authorize amount mismatch -> 422 PAYMENT_AUTHORIZATION_FAILED and the hold is voided', async () => {
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-MISM01',
        branchId,
        reservedDate: '2026-12-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2026-12-10T09:00:00Z'),
        pax: 12,
        guestName: 'Mismatch Guest',
        guestEmail: 'mismatch@example.com',
        guestPhone: '+14155550102',
        guestCountryCode: 'US',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: new Date(clock.now().getTime() + 10 * 60_000),
      })
      .returning();
    await db
      .insert(reservationPayments)
      .values({ reservationId: r!.id, orderId: 'ORD-MISM', authorizedAmount: '100.00', status: 'CREATED' });
    paypal.orders.set('ORD-MISM', { amountUsd: 50, referenceId: 'WBJ-MISM01' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations/WBJ-MISM01/payment/authorize',
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: 'ORD-MISM' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('PAYMENT_AUTHORIZATION_FAILED');
    expect((await reservation(r!.id)).status).toBe('PENDING_PAYMENT');
    const voidJob = (await jobs(r!.id)).find((j) => j.jobType === 'PAYMENT_VOID');
    expect(voidJob).toBeTruthy();
  });

  it('rate limits paypal/authorize to 15 requests per 10 minutes per IP', async () => {
    const call = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/public/reservations/WBJ-NOPE00/payment/authorize',
        headers: { 'idempotency-key': randomUUID() },
        payload: { orderId: 'ORD-NOPE' },
        remoteAddress: '10.9.9.9',
      });
    for (let i = 0; i < 15; i++) expect((await call()).statusCode).toBe(404);
    const limited = await call();
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
  });
});
