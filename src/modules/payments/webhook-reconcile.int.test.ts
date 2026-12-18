import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  telegramChannels,
  telegramLogs,
  webhookEvents,
} from '../../infra/db/schema/index.js';
import { AuthorizationNotHeldError } from '../../ports/payment.port.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { waitForOutboxIdle } from '../../test-support/harness.js';
import { processOutboxBatch } from '../notifications/outbox.js';
import { createPaymentOutboxHandler } from './outbox-handler.js';

describe('PayPal webhooks + outbox split-brain reconcile (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let paypal: FakePaymentAdapter;
  let branchId: string;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    const [b] = await db
      .insert(branches)
      .values({ slug: 'central', nameI18n: { en: 'Central', ko: '왕비집 중앙점' }, address: 'Seoul' })
      .returning();
    branchId = b!.id;
    await db.insert(telegramChannels).values([
      { code: 'HQ', chatId: '-100hq' },
      { code: 'ALERT', chatId: '-100alert' },
    ]);

    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    paypal = new FakePaymentAdapter();
    app = await buildApp({
      env: loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, PAYPAL_WEBHOOK_ID: 'WH-1' }),
      db,
      checkDb: async () => true,
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: paypal,
      },
      logger: false,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  async function seed(opts: {
    status?: 'CONFIRMED' | 'PENDING_PAYMENT' | 'EXPIRED';
    depositStatus?: string;
    payment?: Partial<typeof reservationPayments.$inferInsert>;
  } = {}) {
    seq += 1;
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-WH${String(seq).padStart(4, '0')}`,
        branchId,
        reservedDate: '2026-12-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2026-12-10T09:00:00Z'),
        pax: 12,
        guestName: 'Webhook Guest',
        guestEmail: `wh${seq}@example.com`,
        guestPhone: '+14155550100',
        guestCountryCode: 'US',
        status: opts.status ?? 'CONFIRMED',
        depositStatus: (opts.depositStatus ?? 'AUTHORIZED') as 'AUTHORIZED',
        depositAmount: '100.00',
        ...(opts.status === 'PENDING_PAYMENT'
          ? { pendingExpiresAt: new Date(clock.now().getTime() + 5 * 60_000) }
          : {}),
      })
      .returning();
    const [p] = await db
      .insert(reservationPayments)
      .values({
        reservationId: r!.id,
        orderId: `ORD-WH-${seq}`,
        authorizationId: `AUTH-WH-${seq}`,
        authorizedAmount: '100.00',
        status: 'AUTHORIZED',
        ...opts.payment,
      })
      .returning();
    return { reservation: r!, payment: p! };
  }

  const webhook = (event_type: string, resource: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/paypal',
      payload: { id: `WH-${randomUUID()}`, event_type, resource },
    });
  const pay = async (id: string) =>
    (await db.select().from(reservationPayments).where(eq(reservationPayments.id, id)))[0]!;
  const res = async (id: string) =>
    (await db.select().from(reservations).where(eq(reservations.id, id)))[0]!;
  const audit = async (action: string, targetId: string) =>
    db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.action, action), eq(activityLogs.targetId, targetId)));

  it('AUTHORIZATION.CREATED after TTL voids the late hold and mails PAYMENT_EXPIRED_VOIDED', async () => {
    const { reservation, payment } = await seed({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      payment: { authorizationId: null, status: 'EXPIRED' },
    });
    const r = await webhook('PAYMENT.AUTHORIZATION.CREATED', {
      id: 'AUTH-LATE-1',
      supplementary_data: { related_ids: { order_id: payment.orderId } },
    });
    expect(r.json()).toMatchObject({ processed: true });
    await waitForOutboxIdle(db, clock, payment.reservationId);
    expect((await pay(payment.id)).status).toBe('VOIDED');
    expect(paypal.voidedIds).toContain('AUTH-LATE-1');
    expect((await res(reservation.id)).depositStatus).toBe('EXPIRED');
    expect(await audit('PAYMENT_LATE_AUTH_VOIDED', payment.id)).toHaveLength(1);
    const mails = await db
      .select()
      .from(outboxJobs)
      .where(and(eq(outboxJobs.reservationId, reservation.id), eq(outboxJobs.jobType, 'EMAIL_SEND')));
    expect(mails.map((m) => (m.payloadJson as { systemTemplateCode: string }).systemTemplateCode)).toEqual([
      'PAYMENT_EXPIRED_VOIDED',
    ]);
  });

  it('AUTHORIZATION.CREATED within TTL is left to the authorize call', async () => {
    const { payment } = await seed({
      status: 'PENDING_PAYMENT',
      depositStatus: 'PENDING',
      payment: {
        authorizationId: null,
        status: 'CREATED',
        pendingExpiresAt: new Date(clock.now().getTime() + 5 * 60_000),
      },
    });
    const r = await webhook('PAYMENT.AUTHORIZATION.CREATED', {
      id: 'AUTH-INTIME-1',
      supplementary_data: { related_ids: { order_id: payment.orderId } },
    });
    expect(r.json()).toMatchObject({ processed: false });
    expect((await pay(payment.id)).status).toBe('CREATED');
  });

  it('CAPTURE.COMPLETED converges an unrecorded capture with fee breakdown', async () => {
    const { reservation, payment } = await seed();
    const r = await webhook('PAYMENT.CAPTURE.COMPLETED', {
      id: 'CAP-WH-1',
      amount: { value: '100.00', currency_code: 'USD' },
      seller_receivable_breakdown: { paypal_fee: { value: '4.70' }, net_amount: { value: '95.30' } },
      supplementary_data: { related_ids: { authorization_id: payment.authorizationId } },
    });
    expect(r.json()).toMatchObject({ processed: true });
    expect(await pay(payment.id)).toMatchObject({
      status: 'CAPTURED',
      captureId: 'CAP-WH-1',
      capturedAmount: '100.00',
      providerFee: '4.70',
      netAmount: '95.30',
    });
    expect((await res(reservation.id)).depositStatus).toBe('CAPTURED');
    expect(await audit('PAYMENT_RECONCILE', payment.id)).toHaveLength(1);
  });

  it('CAPTURE.DENIED marks CAPTURE_DECLINED with a branch/HQ message, not an ALERT', async () => {
    const { reservation, payment } = await seed();
    const r = await webhook('PAYMENT.CAPTURE.DENIED', {
      id: 'CAP-WH-DENIED',
      supplementary_data: { related_ids: { authorization_id: payment.authorizationId } },
    });
    expect(r.json()).toMatchObject({ processed: true });
    expect((await pay(payment.id)).status).toBe('CAPTURE_DECLINED');
    expect((await res(reservation.id)).depositStatus).toBe('CAPTURE_DECLINED');
    expect(await audit('PAYMENT_CAPTURE_DECLINED', payment.id)).toHaveLength(1);
    const tg = (await db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, reservation.id)))
      .filter((j) => j.jobType === 'TELEGRAM_SEND')
      .map((j) => j.payloadJson as { targetType: string; eventType: string; text: string });
    expect(tg).toMatchObject([{ targetType: 'HQ', eventType: 'CAPTURE_DECLINED' }]);
    expect(tg[0]!.text.split('\n')[0]).toContain('예약금 매입 거절');
    const alerts = await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'CAPTURE_DECLINED'));
    expect(alerts.filter((a) => a.targetType === 'ALERT')).toHaveLength(0);
  });

  it('CAPTURE.REFUNDED syncs partial then full refund from total_refunded_amount', async () => {
    const { reservation, payment } = await seed({
      depositStatus: 'CAPTURED',
      payment: { status: 'CAPTURED', captureId: 'CAP-WH-R', capturedAmount: '100.00' },
    });
    const refund = (id: string, amount: string, total: string) =>
      webhook('PAYMENT.CAPTURE.REFUNDED', {
        id,
        amount: { value: amount },
        seller_payable_breakdown: { total_refunded_amount: { value: total }, paypal_fee: { value: '2.20' } },
        links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-R' }],
      });
    await refund('REF-1', '50.00', '50.00');
    expect(await pay(payment.id)).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedAmount: '50.00', refundedFee: '2.20' });
    expect((await res(reservation.id)).depositStatus).toBe('PARTIALLY_REFUNDED');
    await refund('REF-2', '50.00', '100.00');
    expect(await pay(payment.id)).toMatchObject({ status: 'REFUNDED', refundedAmount: '100.00', refundedFee: '4.40' });
    expect((await res(reservation.id)).depositStatus).toBe('REFUNDED');
  });

  it('AUTHORIZATION.EXPIRED updates the reservation only for its active hold', async () => {
    const active = await seed();
    await webhook('PAYMENT.AUTHORIZATION.EXPIRED', { id: active.payment.authorizationId });
    expect((await pay(active.payment.id)).status).toBe('EXPIRED');
    expect((await res(active.reservation.id)).depositStatus).toBe('EXPIRED');
    expect(await audit('PAYMENT_EXPIRE', active.payment.id)).toHaveLength(1);

    // Superseded (already VOIDED) hold expiring must not touch the reservation's newer hold.
    const current = await seed();
    const [old] = await db
      .insert(reservationPayments)
      .values({
        reservationId: current.reservation.id,
        orderId: `ORD-OLD-${seq}`,
        authorizationId: `AUTH-OLD-${seq}`,
        authorizedAmount: '100.00',
        status: 'VOIDED',
      })
      .returning();
    await webhook('PAYMENT.AUTHORIZATION.EXPIRED', { id: old!.authorizationId });
    expect((await res(current.reservation.id)).depositStatus).toBe('AUTHORIZED');
  });

  describe('outbox reconcile before re-calling PayPal', () => {
    const outboxDeps = () => ({
      db,
      email: new FakeEmailAdapter(),
      telegram: new FakeTelegramAdapter(),
      eventBus: new AppEventBus(),
      clock,
      paymentJobHandler: createPaymentOutboxHandler(db, paypal, new AppEventBus(), clock, {
        db,
        telegram: new FakeTelegramAdapter(),
        clock,
      }),
    });
    // A job whose previous claim expired mid-flight (attempts already 1, lock in the past).
    const strandedJob = async (
      jobType: 'PAYMENT_VOID' | 'PAYMENT_CAPTURE' | 'PAYMENT_REFUND',
      reservationId: string,
      paymentId: string,
      payload: Record<string, unknown>,
    ) => {
      await db.insert(outboxJobs).values({
        jobType,
        reservationId,
        paymentId,
        payloadJson: { paymentId, ...payload },
        requestKey: `${jobType}:${paymentId}`,
        status: 'RUNNING',
        attempts: 1,
        nextAttemptAt: new Date(clock.now().getTime() - 60_000),
        lockedUntil: new Date(clock.now().getTime() - 1_000),
      });
    };
    const jobStatus = async (paymentId: string) =>
      (await db.select().from(outboxJobs).where(eq(outboxJobs.paymentId, paymentId)))[0]!.status;

    it('void already done at PayPal: converges DB without a second void call', async () => {
      const { reservation, payment } = await seed();
      paypal.authStatus.set(payment.authorizationId!, 'VOIDED');
      await strandedJob('PAYMENT_VOID', reservation.id, payment.id, {
        authorizationId: payment.authorizationId,
      });
      const voidsBefore = paypal.voidedIds.length;
      await processOutboxBatch(outboxDeps(), 10);
      expect(paypal.voidedIds.length).toBe(voidsBefore);
      expect((await pay(payment.id)).status).toBe('VOIDED');
      expect((await res(reservation.id)).depositStatus).toBe('VOIDED');
      expect(await jobStatus(payment.id)).toBe('DONE');
      expect(await audit('PAYMENT_RECONCILE', payment.id)).toHaveLength(1);
    });

    it('void still open at PayPal: calls void normally', async () => {
      const { reservation, payment } = await seed();
      await strandedJob('PAYMENT_VOID', reservation.id, payment.id, {
        authorizationId: payment.authorizationId,
      });
      await processOutboxBatch(outboxDeps(), 10);
      expect(paypal.voidedIds).toContain(payment.authorizationId);
      expect((await pay(payment.id)).status).toBe('VOIDED');
    });

    it('capture on an authorization already VOIDED at PayPal: no capture, PG-DB mismatch alert', async () => {
      const { reservation, payment } = await seed();
      paypal.authStatus.set(payment.authorizationId!, 'VOIDED');
      await strandedJob('PAYMENT_CAPTURE', reservation.id, payment.id, {
        authorizationId: payment.authorizationId,
        amountUsd: 100,
        penaltyRate: 100,
      });
      await processOutboxBatch(outboxDeps(), 10);
      expect(paypal.capturedIds.map((c) => c.authorizationId)).not.toContain(payment.authorizationId);
      expect((await pay(payment.id)).status).toBe('VOIDED');
      expect(await jobStatus(payment.id)).toBe('DONE');
      const alerts = await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'PG_DB_MISMATCH'));
      expect(alerts.length).toBeGreaterThanOrEqual(1);
    });

    it('refund already done at PayPal: converges to REFUNDED without a second refund', async () => {
      const { reservation, payment } = await seed({
        depositStatus: 'CAPTURED',
        payment: { status: 'CAPTURED', captureId: `CAP-REC-${seq + 1}`, capturedAmount: '100.00' },
      });
      paypal.captureStatus.set(payment.captureId!, 'REFUNDED');
      await strandedJob('PAYMENT_REFUND', reservation.id, payment.id, {
        captureId: payment.captureId,
        amountUsd: 100,
        isFull: true,
      });
      const refundsBefore = paypal.refundedIds.length;
      await processOutboxBatch(outboxDeps(), 10);
      expect(paypal.refundedIds.length).toBe(refundsBefore);
      expect(await pay(payment.id)).toMatchObject({ status: 'REFUNDED', refundedAmount: '100.00' });
      expect((await res(reservation.id)).depositStatus).toBe('REFUNDED');
    });
  });

  it('a webhook whose processing threw is processed again on the provider retry, then is a duplicate', async () => {
    const { payment } = await seed({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      payment: { authorizationId: null, status: 'EXPIRED' },
    });
    const body = {
      id: `WH-RETRY-${randomUUID()}`,
      event_type: 'PAYMENT.AUTHORIZATION.CREATED',
      resource: { id: 'AUTH-RETRY-1', supplementary_data: { related_ids: { order_id: payment.orderId } } },
    };
    const send = () => app.inject({ method: 'POST', url: '/api/v1/webhooks/paypal', payload: body });
    // First transaction is the event lock, the second (the late-hold void) fails once.
    const original = db.transaction.bind(db);
    const spy = vi
      .spyOn(db, 'transaction')
      .mockImplementationOnce((fn, cfg) => original(fn, cfg))
      .mockImplementationOnce(() => Promise.reject(new Error('db blip')));
    const failed = await send();
    spy.mockRestore();
    expect(failed.statusCode).toBe(500);
    const [stuck] = await db.select().from(webhookEvents).where(eq(webhookEvents.externalEventId, body.id));
    expect(stuck!.status).toBe('RECEIVED');

    const retried = await send();
    expect(retried.json()).toMatchObject({ duplicate: false, processed: true });
    await waitForOutboxIdle(db, clock, payment.reservationId);
    expect((await pay(payment.id)).status).toBe('VOIDED');
    const [done] = await db.select().from(webhookEvents).where(eq(webhookEvents.externalEventId, body.id));
    expect(done!.status).toBe('PROCESSED');
    expect((await send()).json()).toMatchObject({ duplicate: true, processed: false });
  });

  it('two deliveries of the same event at once: processed once', async () => {
    const { payment } = await seed({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      payment: { authorizationId: null, status: 'EXPIRED' },
    });
    const body = {
      id: `WH-RACE-${randomUUID()}`,
      event_type: 'PAYMENT.AUTHORIZATION.CREATED',
      resource: { id: 'AUTH-RACE-1', supplementary_data: { related_ids: { order_id: payment.orderId } } },
    };
    const results = await Promise.all(
      [1, 2].map(() => app.inject({ method: 'POST', url: '/api/v1/webhooks/paypal', payload: body })),
    );
    expect(results.map((r) => r.json().duplicate).sort()).toEqual([false, true]);
    expect(await audit('PAYMENT_LATE_AUTH_VOIDED', payment.id)).toHaveLength(1);
  });

  it('AUTHORIZATION.CREATED for a FAILED re-authorization order voids the hold', async () => {
    const { payment } = await seed({
      payment: { authorizationId: null, status: 'FAILED', paymentKind: 'INCREMENTAL' },
    });
    const r = await webhook('PAYMENT.AUTHORIZATION.CREATED', {
      id: 'AUTH-FAILED-1',
      supplementary_data: { related_ids: { order_id: payment.orderId } },
    });
    expect(r.json()).toMatchObject({ processed: true });
    await waitForOutboxIdle(db, clock, payment.reservationId);
    expect((await pay(payment.id)).status).toBe('VOIDED');
    expect(paypal.voidedIds).toContain('AUTH-FAILED-1');
  });

  it('Stripe approval after the payment window: the hold Stripe.js already placed is released', async () => {
    const { reservation, payment } = await seed({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      payment: { provider: 'stripe', orderId: `pi_late_${seq + 1}`, authorizationId: null, status: 'CREATED' },
    });
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${reservation.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: payment.orderId },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
    await waitForOutboxIdle(db, clock, payment.reservationId);
    expect((await pay(payment.id)).status).toBe('VOIDED');
    expect(paypal.voidedIds).toContain(payment.orderId);
    expect(await audit('PAYMENT_LATE_AUTH_VOIDED', payment.id)).toHaveLength(1);
    // The webhook for the same hold arriving later does not void it twice.
    const late = await webhook('PAYMENT.AUTHORIZATION.CREATED', {
      id: payment.orderId,
      supplementary_data: { related_ids: { order_id: payment.orderId } },
    });
    expect(late.json()).toMatchObject({ processed: false });
  });

  it('PayPal authorization not CREATED (PENDING): not confirmed, 422, and an alert', async () => {
    const { reservation, payment } = await seed({
      status: 'PENDING_PAYMENT',
      depositStatus: 'PENDING',
      payment: {
        authorizationId: null,
        status: 'CREATED',
        pendingExpiresAt: new Date(clock.now().getTime() + 5 * 60_000),
      },
    });
    paypal.failNext = new AuthorizationNotHeldError('AUTH-PENDING-1', 'PENDING');
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${reservation.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: payment.orderId },
    });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('PAYMENT_AUTHORIZATION_FAILED');
    expect((await res(reservation.id)).status).toBe('PENDING_PAYMENT');
    expect((await pay(payment.id)).status).toBe('CREATED');
    const alerts = await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'PAYMENT_AUTH_NOT_HELD'));
    expect(alerts).toHaveLength(1);
  });

  it('prod boot with PAYMENT_TEST_EMAILS: boots (live $2 test) but sends one ALERT telegram', async () => {
    const telegram = new FakeTelegramAdapter();
    const prodApp = await buildApp({
      env: loadEnv({
        ...fixtureEnvSource,
        NODE_ENV: 'test',
        APP_ENV: 'prod',
        PAYPAL_ENV: 'live',
        PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'w',
        EMAIL_API_KEY: 'k', EMAIL_WEBHOOK_SECRET: 's', TELEGRAM_BOT_TOKEN: 't', TURNSTILE_SECRET_KEY: 'ts',
        PAYMENT_TEST_EMAILS: 'owner@example.com',
      }),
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
    try {
      await vi.waitFor(async () => {
        const logs = await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'PAYMENT_TEST_EMAILS_IN_PROD'));
        expect(logs).toHaveLength(1);
      });
      expect(telegram.sent.at(-1)!.text).toContain('PAYMENT_TEST_EMAILS');
      expect(telegram.sent.at(-1)!.text).not.toContain('owner@example.com');
    } finally {
      await prodApp.close();
    }
  });
});
