import { createHmac, randomUUID } from 'node:crypto';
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
import { activityLogs, adminUsers, branchOperatingHours, branches, reservationPayments, reservations, slotDefaults } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { createAdminSession } from '../auth/session.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
const WHSEC = 'whsec_test';

describe('payment providers: console switch with connection check, guest choice, Stripe webhook', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let adminCookie: string;
  let viewerCookie: string;
  let appSecret: string;
  let stripeCheck: () => Promise<void> = async () => {};

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    const [b] = await db
      .insert(branches)
      .values({ slug: 'myeongdong-central', nameI18n: { en: 'Myeongdong Central', ko: '명동' }, address: 'Seoul', maxPax: 30, bookingCutoffHours: 1 })
      .returning();
    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({ branchId: b!.id, dayOfWeek: dow, isClosed: false, openTime: '11:30:00', closeTime: '22:00:00' });
    }
    await db.insert(slotDefaults).values({ branchId: b!.id, slotTime: '18:00:00', capacity: 5 });

    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    const env = loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, CONSOLE_ORIGIN, SESSION_COOKIE_NAME: COOKIE_NAME, STRIPE_WEBHOOK_SECRET: WHSEC, EMAIL_DRY_RUN: 'false' });
    appSecret = env.APP_SECRET;
    app = await buildApp({
      env,
      db,
      checkDb: async () => true,
      eventBus: new AppEventBus(),
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: new FakePaymentAdapter(),
        paymentChecks: { paypal: async () => {}, stripe: () => stripeCheck() },
      },
      logger: false,
    });
    const session = async (email: string, role: 'ADMIN' | 'VIEWER') => {
      const [u] = await db.insert(adminUsers).values({ email, name: role, role, approvalStatus: 'APPROVED' }).returning();
      const { rawToken } = await createAdminSession(db, { userId: u!.id, ip: '127.0.0.1', userAgent: 'vitest', now: clock.now() });
      return `${COOKIE_NAME}=${rawToken}`;
    };
    adminCookie = await session('admin@wangbijib.com', 'ADMIN');
    viewerCookie = await session('viewer@wangbijib.com', 'VIEWER');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  const setEnabled = (code: string, enabled: boolean, cookie = adminCookie) =>
    app.inject({ method: 'PATCH', url: `/api/v1/admin/payment-providers/${code}`, headers: { cookie, origin: CONSOLE_ORIGIN }, payload: { enabled } });
  const publicProviders = async () => (await app.inject({ method: 'GET', url: '/api/v1/public/payment-providers' })).json().data.providers;
  const book = (extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: { 'x-booking-session': issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken, 'idempotency-key': randomUUID() },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-10',
        slotTime: '18:00',
        pax: 12,
        guestName: 'Group Leader',
        guestEmail: `g${randomUUID().slice(0, 8)}@example.com`,
        guestPhone: `+1415555${Math.floor(1000 + Math.random() * 8999)}`,
        policyAgreed: true,
        policyVersion: 'v',
        turnstileToken: 't',
        ...extra,
      },
    });

  it('starts PayPal-only; Stripe turns on only after a passing check and PayPal goes off with it; the active one cannot be turned off', async () => {
    expect(await publicProviders()).toEqual(['paypal']);
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/payment-providers', headers: { cookie: viewerCookie } })).statusCode).toBe(403);
    expect((await setEnabled('stripe', true, viewerCookie)).statusCode).toBe(403);

    stripeCheck = async () => {
      throw new Error('Stripe GET /v1/balance failed (401): Invalid API Key');
    };
    const failed = await setEnabled('stripe', true);
    expect(failed.statusCode).toBe(422);
    expect(failed.json().error).toMatchObject({ code: 'PROVIDER_CHECK_FAILED' });
    expect(await publicProviders()).toEqual(['paypal']);
    const early = await book({ paymentProvider: 'stripe' });
    expect(early.statusCode, early.body).toBe(400);

    expect((await setEnabled('paypal', false)).json().error.code).toBe('LAST_PROVIDER');

    stripeCheck = async () => {};
    const ok = await setEnabled('stripe', true);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ code: 'stripe', configured: true, enabled: true, checkedAt: clock.now().toISOString() });
    // One provider at a time: PayPal went off in the same step, and both changes are logged.
    expect(await publicProviders()).toEqual(['stripe']);
    expect(await db.select().from(activityLogs).where(eq(activityLogs.action, 'PAYMENT_PROVIDER_UPDATE'))).toHaveLength(2);
    expect((await setEnabled('stripe', false)).json().error.code).toBe('LAST_PROVIDER');
  });

  it('site settings: the all-branches map is off by default and an admin switches it on and off', async () => {
    const read = async () => (await app.inject({ method: 'GET', url: '/api/v1/public/site-settings' })).json().data;
    const set = (allLocationsMap: boolean, headers: Record<string, string> = { cookie: adminCookie, origin: CONSOLE_ORIGIN }) =>
      app.inject({ method: 'PATCH', url: '/api/v1/admin/site-settings', headers, payload: { allLocationsMap } });
    expect(await read()).toEqual({ allLocationsMap: false });
    expect((await set(true, { origin: CONSOLE_ORIGIN })).statusCode).toBe(401);
    expect((await set(true)).json().data).toEqual({ allLocationsMap: true });
    expect(await read()).toEqual({ allLocationsMap: true });
    expect((await set(false)).statusCode).toBe(200);
    expect(await read()).toEqual({ allLocationsMap: false });
    expect(await db.select().from(activityLogs).where(eq(activityLogs.action, 'SITE_SETTING_UPDATE'))).toHaveLength(2);
  });

  it('a new order opens at the one enabled provider; an order made before a switch still settles at its own', async () => {
    expect((await book({ paymentProvider: 'paypal' })).statusCode).toBe(400);
    const viaStripe = (await book()).json().data;
    expect(viaStripe.paypal).toBeNull();
    expect(viaStripe.stripe).toMatchObject({ currency: 'USD', amount: '100.00' });
    expect(viaStripe.stripe.clientSecret).toContain(viaStripe.stripe.paymentIntentId);
    const [row] = await db.select().from(reservationPayments).where(eq(reservationPayments.orderId, viaStripe.stripe.paymentIntentId));
    expect(row!.provider).toBe('stripe');
    expect(JSON.stringify(row!.rawPayload)).not.toContain('secret');

    expect((await setEnabled('paypal', true)).statusCode).toBe(200);
    expect(await publicProviders()).toEqual(['paypal']);
    const byDefault = (await book()).json().data;
    expect(byDefault.stripe).toBeNull();
    expect(byDefault.paypal.orderId).toBeTruthy();

    // Same authorize endpoint for both: the order id is the PaymentIntent id.
    const auth = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${viaStripe.reservationCode}/paypal/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: viaStripe.stripe.paymentIntentId },
    });
    expect(auth.statusCode).toBe(200);
    expect(auth.json().data.status).toBe('CONFIRMED');
  });

  it('Stripe webhook: bad signature 401; a confirmed hold the browser never reported confirms the reservation; replay is a duplicate', async () => {
    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
    const pending = (await book()).json().data;
    const body = JSON.stringify({ id: 'evt_1', type: 'payment_intent.amount_capturable_updated', data: { object: { id: pending.stripe.paymentIntentId } } });
    const t = Math.floor(clock.now().getTime() / 1000);
    const send = (signature: string) =>
      app.inject({ method: 'POST', url: '/api/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, payload: body });
    expect((await send(`t=${t},v1=${'0'.repeat(64)}`)).statusCode).toBe(401);
    const good = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
    expect((await send(good)).json()).toMatchObject({ ok: true, duplicate: false, processed: true });
    const [r] = await db.select().from(reservations).where(eq(reservations.reservationCode, pending.reservationCode));
    expect(r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTHORIZED' });
    expect((await send(good)).json()).toMatchObject({ duplicate: true });
    // Other routes still parse JSON bodies normally.
    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
  });
});

describe('RoutingPaymentAdapter', () => {
  it('new orders go where asked, later calls follow the id, and a missing Stripe key fails instead of using PayPal', async () => {
    const paypal = new FakePaymentAdapter();
    const stripe = new FakePaymentAdapter();
    const both = new RoutingPaymentAdapter(paypal, stripe);
    await both.createOrder({ provider: 'stripe', amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q' });
    await both.createOrder({ amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q' });
    await both.authorizeOrder({ orderId: 'pi_123', requestId: 'q' });
    await both.authorizeOrder({ orderId: '5O190127TN364715T', requestId: 'q' });
    await both.voidAuthorization({ authorizationId: 'pi_123', requestId: 'q' });
    await both.refundCapture({ captureId: 'ch_1', amountUsd: 1, requestId: 'q' });
    expect(stripe.authorizedOrderIds).toEqual(['pi_123']);
    expect(paypal.authorizedOrderIds).toEqual(['5O190127TN364715T']);
    expect(stripe.voidedIds).toEqual(['pi_123']);
    expect(stripe.refundedIds).toHaveLength(1);

    const paypalOnly = new RoutingPaymentAdapter(paypal, null);
    await expect(paypalOnly.createOrder({ provider: 'stripe', amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q' })).rejects.toThrow('Stripe is not configured');
    await expect(paypalOnly.getAuthorization({ authorizationId: 'pi_1' })).rejects.toThrow('Stripe is not configured');
  });
});
