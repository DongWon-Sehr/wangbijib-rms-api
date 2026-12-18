// A deposit job that died (DEAD) is fixed by pressing the original button again, for PayPal and Stripe alike
// (payment-and-deposit-policy.md 6.4): the detail shows the failure, then void / no-show capture / refund succeed.
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { RoutingPaymentAdapter } from '../../adapters/payment-router.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { adminUsers, branchOperatingHours, branches, outboxJobs, reservationPayments, reservations, slotDefaults } from '../../infra/db/schema/index.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { createAdminSession } from '../auth/session.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createPaymentOutboxHandler } from './outbox-handler.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';

describe('DEAD deposit job -> original deposit button again (PayPal and Stripe)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let cookie: string;
  let branchId: string;
  let seq = 0;
  const fakes = { paypal: new FakePaymentAdapter(), stripe: new FakePaymentAdapter() };
  // 2026-12-05 10:00 KST
  const clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    const [b] = await db.insert(branches).values({ slug: 'central', nameI18n: { en: 'Central', ko: '중앙점' }, address: 'Seoul', maxPax: 40 }).returning();
    branchId = b!.id;
    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({ branchId, dayOfWeek: dow, isClosed: false, openTime: '11:30:00', closeTime: '22:00:00' });
    }
    await db.insert(slotDefaults).values({ branchId, slotTime: '18:00:00', capacity: 20 });
    app = await buildApp({
      env: loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, CONSOLE_ORIGIN, SESSION_COOKIE_NAME: COOKIE_NAME }),
      db,
      checkDb: async () => true,
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: new RoutingPaymentAdapter(fakes.paypal, fakes.stripe),
      },
      logger: false,
    });
    const [admin] = await db.insert(adminUsers).values({ email: 'a@w.com', name: 'A', role: 'ADMIN', approvalStatus: 'APPROVED' }).returning();
    cookie = `${COOKIE_NAME}=${(await createAdminSession(db, { userId: admin!.id, now: clock.now() })).rawToken}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  async function seed(provider: 'paypal' | 'stripe', reservedDate: string, opts: { captured?: boolean } = {}) {
    seq += 1;
    const authId = provider === 'stripe' ? `pi_dead${seq}` : `AUTH-DEAD-${seq}`;
    const captureId = provider === 'stripe' ? `ch_dead${seq}` : `CAP-DEAD-${seq}`;
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-DD${String(seq).padStart(3, '0')}`,
        branchId,
        reservedDate,
        slotTime: '18:00:00',
        reservedAt: new Date(`${reservedDate}T18:00:00+09:00`),
        pax: 25,
        guestName: 'Dead Job Guest',
        guestEmail: `dead${seq}@example.com`,
        guestPhone: '+14155550100',
        guestCountryCode: 'US',
        status: opts.captured ? 'NO_SHOW' : 'CONFIRMED',
        depositStatus: opts.captured ? 'CAPTURED' : 'AUTHORIZED',
        depositAmount: '200.00',
      })
      .returning();
    const [p] = await db
      .insert(reservationPayments)
      .values({
        reservationId: r!.id,
        provider,
        orderId: provider === 'stripe' ? `pi_dead${seq}` : `ORD-DEAD-${seq}`,
        authorizationId: authId,
        authorizedAmount: '200.00',
        status: opts.captured ? 'CAPTURED' : 'AUTHORIZED',
        authorizedAt: clock.now(),
        expiresAt: new Date(clock.now().getTime() + 6 * 86_400_000),
        ...(opts.captured ? { captureId, capturedAmount: '200.00', capturedAt: clock.now() } : {}),
      })
      .returning();
    return { id: r!.id, paymentId: p!.id, authId, captureId, version: r!.version };
  }

  const post = (id: string, action: 'void' | 'capture' | 'refund', payload: object = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id}/deposit/${action}`,
      headers: { cookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
      payload,
    });
  const detail = async (id: string) =>
    (await app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${id}`, headers: { cookie } })).json().data;
  const payment = async (id: string) => (await db.select().from(reservationPayments).where(eq(reservationPayments.id, id)))[0]!;
  // A permanent provider refusal kills the job on its first attempt.
  const refuseNext = (provider: 'paypal' | 'stripe') => {
    fakes[provider].failNext = new ExternalProviderError(`${provider} 400: provider refused`, 400, true);
  };

  for (const provider of ['paypal', 'stripe'] as const) {
    it(`${provider}: void died on 예약 취소 -> detail shows the failure -> deposit/void on CANCELLED succeeds`, async () => {
      const r = await seed(provider, '2026-12-10');
      refuseNext(provider);
      const cancel = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${r.id}/status`,
        headers: { cookie, origin: CONSOLE_ORIGIN },
        payload: { version: r.version, status: 'CANCELLED' },
      });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.json().data.depositProcessing).toBe('RETRYING');
      expect((await payment(r.paymentId)).status).toBe('AUTHORIZED');

      const failed = await detail(r.id);
      expect(failed.status).toBe('CANCELLED');
      expect(failed.depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_VOID', status: 'DEAD', attempts: 1 });
      expect(failed.depositJobs[0].lastError).toContain('provider refused');

      const res = await post(r.id, 'void', { reason: 'void failed earlier' });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.depositProcessing).toBe('COMPLETED');
      expect(fakes[provider].voidedIds).toContain(r.authId);
      expect((await payment(r.paymentId)).status).toBe('VOIDED');
      const after = await detail(r.id);
      expect(after.depositStatus).toBe('VOIDED');
      expect(after.depositJobs).toHaveLength(1);
      expect(after.depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_VOID', status: 'DONE', lastError: null });
      // The re-run used a fresh provider idempotency key (Stripe replays a stored error for a reused key).
      const [job] = await db.select().from(outboxJobs).where(eq(outboxJobs.paymentId, r.paymentId));
      expect((job!.payloadJson as { providerRequestId?: string }).providerRequestId).toMatch(new RegExp(`^void:${r.paymentId}:`));
    });

    it(`${provider}: capture died on 노쇼 확정 -> deposit/capture on NO_SHOW captures 100%`, async () => {
      const r = await seed(provider, '2026-12-04');
      expect((await post(r.id, 'capture')).json().error.details.reason).toBe('INVALID_STATUS'); // still CONFIRMED
      refuseNext(provider);
      const ns = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${r.id}/status`,
        headers: { cookie, origin: CONSOLE_ORIGIN },
        payload: { version: r.version, status: 'NO_SHOW', reason: 'No contact' },
      });
      expect(ns.statusCode).toBe(200);
      expect(ns.json().data.depositProcessing).toBe('RETRYING');
      expect((await detail(r.id)).depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_CAPTURE', status: 'DEAD' });

      const res = await post(r.id, 'capture');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toMatchObject({ captureAmountUsd: 200, depositProcessing: 'COMPLETED' });
      expect(fakes[provider].capturedIds).toContainEqual({ authorizationId: r.authId, amountUsd: 200 });
      expect(await payment(r.paymentId)).toMatchObject({ status: 'CAPTURED', penaltyRate: 100, captureReason: 'NO_SHOW' });
      const after = await detail(r.id);
      expect(after.depositStatus).toBe('CAPTURED');
      expect(after.depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_CAPTURE', status: 'DONE' });
      expect((await post(r.id, 'capture')).statusCode).toBe(409); // nothing held any more
    });

    it(`${provider}: refund died -> deposit/refund again succeeds`, async () => {
      const r = await seed(provider, '2026-12-04', { captured: true });
      refuseNext(provider);
      const first = await post(r.id, 'refund', { refundRate: 100, reason: 'goodwill refund' });
      expect(first.statusCode).toBe(200);
      expect(first.json().data.depositProcessing).toBe('RETRYING');
      expect((await detail(r.id)).depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_REFUND', status: 'DEAD' });

      const again = await post(r.id, 'refund', { refundRate: 50, reason: 'half after all' });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().data).toMatchObject({ refundAmountUsd: 100, depositProcessing: 'COMPLETED' });
      expect(fakes[provider].refundedIds).toContainEqual({ captureId: r.captureId, amountUsd: 100 });
      expect((await payment(r.paymentId)).status).toBe('PARTIALLY_REFUNDED');
      expect((await detail(r.id)).depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_REFUND', status: 'DONE' });
    });
  }

  it('a deposit job still queued or running blocks another money action (409 DEPOSIT_JOB_IN_PROGRESS)', async () => {
    const r = await seed('paypal', '2026-12-04');
    fakes.paypal.failNext = new Error('PayPal upstream timeout');
    const ns = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${r.id}/status`,
      headers: { cookie, origin: CONSOLE_ORIGIN },
      payload: { version: r.version, status: 'NO_SHOW', reason: 'No contact' },
    });
    expect(ns.json().data.depositJobs[0]).toMatchObject({ jobType: 'PAYPAL_CAPTURE', status: 'PENDING' });
    const res = await post(r.id, 'void');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('DEPOSIT_JOB_IN_PROGRESS');
    expect(fakes.paypal.voidedIds).not.toContain(r.authId);
  });

  // api 1.4.0 = release 1 of the provider-neutral rename: old and new spellings run side by side during the deploy.
  it('release 1: PAYPAL_* (queued before 1.4.0) and PAYMENT_* (release 2) jobs both run; an unknown type goes DEAD, never DONE', async () => {
    const handler = createPaymentOutboxHandler(db, new RoutingPaymentAdapter(fakes.paypal, fakes.stripe), new AppEventBus(), clock);
    const oldJob = await seed('paypal', '2026-12-20');
    const newJob = await seed('stripe', '2026-12-20');
    const run = async (r: { id: string; paymentId: string; authId: string }, jobType: string) => {
      const [job] = await db
        .insert(outboxJobs)
        .values({ jobType: jobType as never, reservationId: r.id, paymentId: r.paymentId, payloadJson: { authorizationId: r.authId, paymentId: r.paymentId }, requestKey: `void:${r.paymentId}` })
        .returning();
      await handler(job!);
    };
    await run(oldJob, 'PAYPAL_VOID');
    await run(newJob, 'PAYMENT_VOID');
    expect(fakes.paypal.voidedIds).toContain(oldJob.authId);
    expect(fakes.stripe.voidedIds).toContain(newJob.authId);
    expect((await payment(oldJob.paymentId)).status).toBe('VOIDED');
    expect((await payment(newJob.paymentId)).status).toBe('VOIDED');
    // The console reads paymentJobType; jobType keeps the old name until release 2.
    expect((await detail(newJob.id)).depositJobs[0]).toMatchObject({ paymentJobType: 'PAYMENT_VOID', jobType: 'PAYPAL_VOID' });

    const [unknown] = await db.insert(outboxJobs).values({ jobType: 'EMAIL_SEND', payloadJson: {}, requestKey: `unknown:${randomUUID()}` }).returning();
    await expect(handler({ ...unknown!, jobType: 'PAYMENT_SOMETHING' as never })).rejects.toThrow('No handler for outbox jobType PAYMENT_SOMETHING');
  });

  it('release 1: the PG fee is provider_fee, sent as providerFeeUsd and (deprecated, same value) paypalFeeUsd', async () => {
    const r = await seed('stripe', '2026-12-04', { captured: true });
    await db.update(reservationPayments).set({ providerFee: '7.25' }).where(eq(reservationPayments.id, r.paymentId));
    expect((await detail(r.id)).payments[0]).toMatchObject({ providerFeeUsd: 7.25, paypalFeeUsd: 7.25 });
  });
});
