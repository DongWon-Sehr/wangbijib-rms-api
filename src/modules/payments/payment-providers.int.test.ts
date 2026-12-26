import { createHmac, randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { ExternalProviderError } from '../../ports/email.port.js';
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
import { activityLogs, adminUsers, bookingPolicy, branchOperatingHours, branches, outboxJobs, reservationPayments, reservations, slotDefaults, telegramChannels, telegramLogs, userBranchPermissions } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { createAdminSession } from '../auth/session.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { holdSavedCardsJob } from './jobs.js';
import { DEFAULT_DEPOSIT_TIERS } from '../../test-support/harness.js';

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
  let managerCookie: string;
  let appSecret: string;
  let manageSecret: string;
  let branchId: string;
  const pay = new FakePaymentAdapter();
  let stripeCheck: () => Promise<void> = async () => {};

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    const [b] = await db
      .insert(branches)
      .values({ slug: 'myeongdong-central', nameI18n: { en: 'Myeongdong Central', ko: '명동' }, address: 'Seoul', maxPax: 30 })
      .returning();
    await db.update(bookingPolicy).set({ bookingCutoffHours: 1 });
    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({ branchId: b!.id, dayOfWeek: dow, isClosed: false, openTime: '11:30:00', closeTime: '22:00:00' });
    }
    await db.insert(slotDefaults).values({ branchId: b!.id, slotTime: '18:00:00', capacity: 5 });

    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    const env = loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, CONSOLE_ORIGIN, SESSION_COOKIE_NAME: COOKIE_NAME, STRIPE_WEBHOOK_SECRET: WHSEC, EMAIL_DRY_RUN: 'false' });
    appSecret = env.APP_SECRET;
    manageSecret = env.MANAGE_TOKEN_SECRET;
    branchId = b!.id;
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
        payment: pay,
        paymentChecks: { paypal: async () => {}, stripe: () => stripeCheck() },
      },
      logger: false,
    });
    const session = async (email: string, role: 'ADMIN' | 'MANAGER' | 'VIEWER') => {
      const [u] = await db.insert(adminUsers).values({ email, name: role, role, approvalStatus: 'APPROVED' }).returning();
      await db.insert(userBranchPermissions).values({ userId: u!.id, branchId: b!.id });
      const { rawToken } = await createAdminSession(db, { userId: u!.id, ip: '127.0.0.1', userAgent: 'vitest', now: clock.now() });
      return `${COOKIE_NAME}=${rawToken}`;
    };
    adminCookie = await session('admin@wangbijib.com', 'ADMIN');
    viewerCookie = await session('viewer@wangbijib.com', 'VIEWER');
    managerCookie = await session('manager@wangbijib.com', 'MANAGER');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  const setEnabled = (code: string, enabled: boolean, cookie = adminCookie) =>
    app.inject({ method: 'PATCH', url: `/api/v1/admin/payment-providers/${code}`, headers: { cookie, origin: CONSOLE_ORIGIN }, payload: { enabled } });
  const publicProviders = async () => (await app.inject({ method: 'GET', url: '/api/v1/public/payment-providers' })).json().data.providers;
  const book = (extra: Record<string, unknown> = {}, remoteAddress?: string) =>
    app.inject({
      method: 'POST',
      ...(remoteAddress ? { remoteAddress } : {}),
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
      url: `/api/v1/public/reservations/${viaStripe.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: viaStripe.stripe.paymentIntentId },
    });
    expect(auth.statusCode).toBe(200);
    expect(auth.json().data.status).toBe('CONFIRMED');
  });

  it('Stripe webhook: bad signature 401; a confirmed hold the browser never reported confirms the reservation; replay is a duplicate', async () => {
    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
    const pending = (await book({ reservedDate: '2026-12-07' })).json().data;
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

  it.each(['automatic', 'expired'])('Stripe webhook: a hold Stripe cancelled itself (cancellation_reason %s) is EXPIRED', async (reason) => {
    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
    // Own client address: the booking rate limit is per IP and the later tests book a lot.
    const pending = (await book({ reservedDate: '2026-12-06' }, `10.0.0.${reason.length}`)).json().data;
    const piId = pending.stripe.paymentIntentId;
    const t = Math.floor(clock.now().getTime() / 1000);
    const send = (type: string, object: Record<string, unknown>) => {
      const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object } });
      const sig = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
      return app.inject({ method: 'POST', url: '/api/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, payload: body });
    };
    expect((await send('payment_intent.amount_capturable_updated', { id: piId })).json()).toMatchObject({ processed: true });
    const [held] = await db.select().from(reservationPayments).where(eq(reservationPayments.orderId, piId));
    expect(held!.status).toBe('AUTHORIZED');
    // Real Stripe holds use the PaymentIntent id as the authorization id; the fake adapter mints its own.
    // 'automatic' before Stripe API version 2025-03-31.basil, 'expired' from it on.
    const cancel = await send('payment_intent.canceled', { id: held!.authorizationId, status: 'canceled', cancellation_reason: reason });
    expect(cancel.json()).toMatchObject({ processed: true });
    const [r] = await db.select().from(reservations).where(eq(reservations.id, held!.reservationId));
    expect(r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'EXPIRED' });
    const [p] = await db.select().from(reservationPayments).where(eq(reservationPayments.id, held!.id));
    expect(p!.status).toBe('EXPIRED');
  });

  it('Stripe, visit more than 3 days away: the card is saved, the hold comes 3 days before; a refusal keeps the reservation and asks the guest to pay again', async () => {
    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
    const authorize = (code: string, orderId: string) =>
      app.inject({ method: 'POST', url: `/api/v1/public/reservations/${code}/payment/authorize`, headers: { 'idempotency-key': randomUUID() }, payload: { orderId } });
    const cfg: NotificationRuntimeConfig = {
      manageTokenSecret: manageSecret,
      bookingOrigin: 'https://booking.example.com',
      consoleOrigin: CONSOLE_ORIGIN,
      outbox: { db, email: new FakeEmailAdapter(), telegram: new FakeTelegramAdapter(), eventBus: new AppEventBus(), clock },
    };
    const job = () => holdSavedCardsJob(db, clock, pay, cfg);
    // Cards saved by the tests above are not part of this one.
    await db.update(reservationPayments).set({ status: 'VOIDED' }).where(eq(reservationPayments.status, 'CARD_SAVED'));
    const state = async (code: string) => {
      const [r] = await db.select().from(reservations).where(eq(reservations.reservationCode, code));
      const pays = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, r!.id));
      return { r: r!, pays, token: issueManageToken(manageSecret, r!.id, r!.manageTokenVersion) };
    };

    // Inside the window (hold from 3 days before, 12:00 KST) nothing changes: the card is held at once.
    const near = (await book({ reservedDate: '2026-12-07' })).json().data;
    expect(near.stripe.holdAt).toBeNull();

    const far = (await book({ reservedDate: '2026-12-20' })).json().data;
    expect(far.stripe.holdAt).toBe('2026-12-17T03:00:00.000Z');
    const saved = await authorize(far.reservationCode, far.stripe.paymentIntentId);
    expect(saved.json().data).toMatchObject({ status: 'CONFIRMED', depositStatus: 'CARD_SAVED', totalAuthorizedAmountUsd: 0, depositExpiresAt: null, depositHoldAt: '2026-12-17T03:00:00.000Z' });
    let s = await state(far.reservationCode);
    // Card-save finalize returns the same manage token as the mail link.
    expect(saved.json().data.manageToken).toBe(s.token);
    expect(s.r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'CARD_SAVED', depositAmount: '100.00' });
    expect(s.pays[0]).toMatchObject({ status: 'CARD_SAVED', authorizationId: null, provider: 'stripe' });
    expect(s.pays[0]!.savedCustomerId).toBeTruthy();
    // Only the masked card is kept here; admins and staff see it.
    expect(s.pays[0]).toMatchObject({ cardBrand: 'VISA', cardLast4: '4242' });
    // Mails: only the saved-card booking is told about the later hold; a hold placed at booking reads as before.
    const mailsOf = async (code: string, template: string) => {
      const [r] = await db.select().from(reservations).where(eq(reservations.reservationCode, code));
      return (await db.select().from(outboxJobs))
        .map((j) => ({ reservationId: j.reservationId, ...(j.payloadJson as { systemTemplateCode?: string; html?: string }) }))
        .filter((j) => j.reservationId === r!.id && j.systemTemplateCode === template);
    };
    const confirmMail = await mailsOf(far.reservationCode, 'BOOKING_CONFIRMED');
    expect(confirmMail).toHaveLength(1);
    expect(confirmMail[0]!.html).toContain('Nothing is held on your card today');
    expect(confirmMail[0]!.html).toContain('Dec 17, 2026, 12:00 PM (Korea time)');
    expect(confirmMail[0]!.html).toContain('cancelled automatically');
    // The browser and the provider's webhook confirm the same order at once: both succeed, the hold stays, one mail.
    const both = await Promise.all([
      authorize(near.reservationCode, near.stripe.paymentIntentId),
      authorize(near.reservationCode, near.stripe.paymentIntentId),
    ]);
    expect(both.map((r) => r.json().data?.depositStatus)).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    const raced = await state(near.reservationCode);
    expect(raced.r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTHORIZED' });
    expect(raced.pays[0]).toMatchObject({ status: 'AUTHORIZED' });
    const heldAtBooking = await mailsOf(near.reservationCode, 'BOOKING_CONFIRMED');
    expect(heldAtBooking).toHaveLength(1);
    expect(heldAtBooking[0]!.html).not.toContain('Nothing is held');

    // The provider is shown to admins only.
    const detail = async (cookie: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${s.r.id}`, headers: { cookie } })).json().data.payments[0];
    expect(await detail(adminCookie)).toMatchObject({ provider: 'stripe', cardBrand: 'VISA', cardLast4: '4242' });
    expect(await detail(viewerCookie)).toMatchObject({ provider: null, cardLast4: '4242' });

    // More guests: no new checkout, the saved card will simply be held for more.
    const grown = await app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${s.token}`, payload: { version: s.r.version, pax: 22 } });
    expect(grown.json().data).toMatchObject({ requiresAdditionalDeposit: false, depositStatus: 'CARD_SAVED', totalAuthorizedAmountUsd: 0, depositHoldAmountUsd: 200, depositHoldAt: '2026-12-17T03:00:00.000Z' });

    // Too early: nothing is held.
    expect(await job()).toEqual({ held: 0, failed: 0, dropped: 0, cancelled: 0 });
    clock.set('2026-12-17T03:00:00Z');
    expect(await job()).toEqual({ held: 1, failed: 0, dropped: 0, cancelled: 0 });
    expect(pay.savedCardHolds.at(-1)).toMatchObject({ amountUsd: 200 });
    expect(await mailsOf(far.reservationCode, 'DEPOSIT_HOLD_PLACED')).toHaveLength(1);
    s = await state(far.reservationCode);
    expect(s.r.depositStatus).toBe('AUTHORIZED');
    expect(s.pays[0]).toMatchObject({ status: 'AUTHORIZED' });
    expect(s.pays[0]!.authorizationId).toBeTruthy();
    // While its hold is open the saved card stays at the provider.
    expect(s.pays[0]!.savedCustomerId).toBeTruthy();
    expect(pay.deletedSavedCards).not.toContain(s.pays[0]!.savedCustomerId);
    expect(await job()).toEqual({ held: 0, failed: 0, dropped: 0, cancelled: 0 });

    // A refused card: the reservation stays, staff and guest are told, and the manage page opens a new checkout.
    clock.set('2026-12-05T01:00:00Z');
    const second = (await book({ reservedDate: '2026-12-21' })).json().data;
    await authorize(second.reservationCode, second.stripe.paymentIntentId);
    const cancelledLater = (await book({ reservedDate: '2026-12-22' })).json().data;
    await authorize(cancelledLater.reservationCode, cancelledLater.stripe.paymentIntentId);
    await db.update(reservations).set({ status: 'CANCELLED' }).where(eq(reservations.reservationCode, cancelledLater.reservationCode));
    const goneCustomer = (await state(cancelledLater.reservationCode)).pays[0]!.savedCustomerId!;
    clock.set('2026-12-18T03:00:00Z');
    // A key without permission is not a refused card: nothing changes for the guest and the batch alert fires.
    pay.failNext = new ExternalProviderError('Stripe POST /v1/payment_intents failed (403): more_permissions_required', 403, true);
    await expect(job()).rejects.toThrow('403');
    expect((await state(second.reservationCode)).r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'CARD_SAVED' });
    pay.failNext = new ExternalProviderError('Stripe POST /v1/payment_intents failed (402): card_declined', 402, true);
    expect(await job()).toEqual({ held: 0, failed: 1, dropped: 0, cancelled: 0 });
    expect((await state(cancelledLater.reservationCode)).pays[0]).toMatchObject({ status: 'VOIDED' });
    // Cancelled before the hold, or refused: the card is deleted at the provider on the next run, the masked card stays.
    expect(pay.deletedSavedCards).toContain(goneCustomer);
    expect((await state(cancelledLater.reservationCode)).pays[0]).toMatchObject({ savedCustomerId: null, savedPaymentMethodId: null, cardLast4: '4242' });
    expect((await state(second.reservationCode)).pays[0]).toMatchObject({ status: 'FAILED', savedCustomerId: null });
    s = await state(second.reservationCode);
    expect(s.r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTH_FAILED' });
    expect(s.pays[0]).toMatchObject({ status: 'FAILED' });
    const mails = (await db.select().from(outboxJobs)).filter((j) => j.reservationId === s.r.id && (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_AUTH_FAILED');
    expect(mails).toHaveLength(1);

    const retry = (await app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${s.token}`, payload: { version: s.r.version } })).json().data;
    expect(retry).toMatchObject({ requiresAdditionalDeposit: true, reauthorizationReason: 'DEPOSIT_RETRY', newDepositAmountUsd: 100 });
    // 3 days before the visit the hold is placed right away, not saved again.
    expect(retry.stripe.holdAt).toBeNull();
    const paid = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${s.token}/payment/authorize-additional`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: retry.stripe.paymentIntentId },
    });
    expect(paid.json().data).toMatchObject({ depositStatus: 'AUTHORIZED', totalAuthorizedAmountUsd: 100 });

    // Refused and not paid again: cancelled when free cancellation ends (2 days before, 00:00 KST), not before.
    clock.set('2026-12-05T01:00:00Z');
    const third = (await book({ reservedDate: '2026-12-22' })).json().data;
    await authorize(third.reservationCode, third.stripe.paymentIntentId);
    clock.set('2026-12-19T03:00:00Z');
    pay.failNext = new ExternalProviderError('Stripe POST /v1/payment_intents failed (402): card_declined', 402, true);
    expect(await job()).toEqual({ held: 0, failed: 1, dropped: 0, cancelled: 0 });
    s = await state(third.reservationCode);
    const failedDetail = (await app.inject({ method: 'GET', url: `/api/v1/public/manage/${s.token}` })).json().data;
    expect(failedDetail).toMatchObject({ depositStatus: 'AUTH_FAILED', depositRetryDeadline: '2026-12-19T15:00:00.000Z' });
    clock.set('2026-12-19T14:59:00Z');
    expect(await job()).toMatchObject({ cancelled: 0 });
    clock.set('2026-12-19T15:00:00Z');
    expect(await job()).toMatchObject({ cancelled: 1 });
    s = await state(third.reservationCode);
    expect(s.r).toMatchObject({ status: 'CANCELLED', cancelReason: 'DEPOSIT_AUTH_FAILED' });
    // The one that paid again keeps its reservation.
    expect((await state(second.reservationCode)).r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTHORIZED' });
    const cancelMails = (await db.select().from(outboxJobs)).filter((j) => j.reservationId === s.r.id && (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'BOOKING_CANCELLED');
    expect(cancelMails).toHaveLength(1);
    expect((cancelMails[0]!.payloadJson as { html: string }).html).toContain('cancelled automatically because the deposit hold could not be placed');
    expect(await job()).toMatchObject({ cancelled: 0 });

    // A provider error (not a refused card) until free cancellation ends: retries stop, staff are alerted, and the
    // reservation is neither cancelled nor the guest mailed.
    await db.insert(telegramChannels).values([{ code: 'HQ', chatId: '-100hq' }, { code: 'ALERT', chatId: '-100alert' }]).onConflictDoNothing();
    // Seeded directly: the public booking rate limit is used up by now.
    const [fr] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-STOP01', branchId, reservedDate: '2026-12-23', slotTime: '18:00:00',
        reservedAt: new Date('2026-12-23T09:00:00Z'), pax: 12, guestName: 'Stop Guest', guestEmail: 'stop@example.com',
        guestPhone: '+14155559999', guestCountryCode: 'US', status: 'CONFIRMED', depositStatus: 'CARD_SAVED', depositAmount: '100.00',
      })
      .returning();
    await db.insert(reservationPayments).values({
      reservationId: fr!.id, provider: 'stripe', orderId: 'seti_stop01', authorizedAmount: '100.00', status: 'CARD_SAVED',
      savedCustomerId: 'cus_stop01', savedPaymentMethodId: 'pm_stop01',
    });
    const fourth = { reservationCode: 'WBJ-STOP01' };
    clock.set('2026-12-20T14:59:00Z');
    pay.failNext = new ExternalProviderError('Stripe POST /v1/payment_intents failed (503)', 503, false);
    await expect(job()).rejects.toThrow('503');
    expect((await state(fourth.reservationCode)).r.depositStatus).toBe('CARD_SAVED');
    clock.set('2026-12-20T15:00:00Z');
    pay.failNext = new ExternalProviderError('Stripe POST /v1/payment_intents failed (503)', 503, false);
    expect(await job()).toMatchObject({ held: 0, failed: 1 });
    s = await state(fourth.reservationCode);
    expect(s.r).toMatchObject({ status: 'CONFIRMED', depositStatus: 'AUTH_FAILED' });
    expect(s.pays[0]).toMatchObject({ status: 'FAILED', rawPayload: { holdRetryStopped: true } });
    expect(await job()).toMatchObject({ held: 0, cancelled: 0 });
    expect((await state(fourth.reservationCode)).r.status).toBe('CONFIRMED');
    // Branch + 통합 예약알림 '예약금 가승인 실패' message (no ALERT, no guest mail).
    const stopTg = (await db.select().from(outboxJobs)).filter((j) => j.reservationId === s.r.id && j.jobType === 'TELEGRAM_SEND')
      .map((j) => j.payloadJson as { targetType: string; eventType: string; text: string });
    expect(stopTg).toMatchObject([{ targetType: 'HQ', eventType: 'SAVED_CARD_HOLD_STOPPED' }]);
    expect(stopTg[0]!.text).toContain('예약금 가승인 실패');
    expect(stopTg[0]!.text).toContain('결제사 오류로 가승인을 하지 못했습니다');
    expect(await db.select().from(telegramLogs).where(and(eq(telegramLogs.eventType, 'SAVED_CARD_HOLD_STOPPED'), eq(telegramLogs.targetType, 'ALERT')))).toHaveLength(0);
    const guestMails = (await db.select().from(outboxJobs)).filter((j) => j.reservationId === s.r.id && (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'DEPOSIT_AUTH_FAILED');
    expect(guestMails).toHaveLength(0);
    clock.set('2026-12-05T01:00:00Z');
    void branchId;
  });

  it('booking policy (all branches): 30 days is the cap; PayPal cannot be switched on while it is over 21 days, nor raised over 21 while PayPal is on', async () => {
    const patchPolicy = (payload: Record<string, unknown>, cookie = adminCookie) =>
      app.inject({ method: 'PATCH', url: '/api/v1/admin/booking-policy', headers: { cookie, origin: CONSOLE_ORIGIN }, payload });
    const readPolicy = async () => (await app.inject({ method: 'GET', url: '/api/v1/public/booking-policy' })).json().data;
    const policyLogs = () => db.select().from(activityLogs).where(eq(activityLogs.action, 'BOOKING_POLICY_UPDATE'));
    const tier = { depositTiers: DEFAULT_DEPOSIT_TIERS }; // migration 0038 default
    expect(await readPolicy()).toEqual({ bookingCutoffHours: 1, modifyCutoffMinutes: 30, cancelCutoffMinutes: 1, maxAdvanceDays: 21, ...tier });
    expect((await patchPolicy({ maxAdvanceDays: 14 }, managerCookie)).statusCode).toBe(403);
    expect((await patchPolicy({ depositTiers: [] }, managerCookie)).statusCode).toBe(403);
    // Deposit tiers: full replacement, 0..20 rows, integers, 1 <= min <= max <= 79, $1..$10000, ascending without overlap.
    const row = (minPax: number, maxPax: number, amountUsd = 50) => ({ minPax, maxPax, amountUsd });
    const bads = [
      [row(0, 8)], [row(5, 80)], [row(9, 5)], [row(5, 8, 0)], [row(5, 8, 10_001)], [row(5.5, 8)], [row(5, 8, 50.5)],
      [row(9, 19), row(5, 8)], // unsorted
      [row(5, 9), row(9, 19)], // overlap at 9
      Array.from({ length: 21 }, (_, i) => row(i + 1, i + 1)),
    ];
    for (const depositTiers of bads) {
      const res = await patchPolicy({ depositTiers });
      expect(res.statusCode, JSON.stringify(depositTiers)).toBe(400);
      expect(res.json().error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'DEPOSIT_TIERS_INVALID' } });
    }
    expect((await patchPolicy({ depositTiers: [{ minPax: 5, maxPax: 8 }] })).statusCode).toBe(400); // missing amount (schema)
    expect(await readPolicy()).toMatchObject(tier);
    // Gaps are fine (3-4 and 10-12 owe nothing else); 20 rows is the cap.
    const gappy = [row(3, 4, 30), row(10, 12, 120)];
    const tierPatch = await patchPolicy({ depositTiers: gappy });
    expect(tierPatch.statusCode, tierPatch.body).toBe(200);
    expect(tierPatch.json().data).toMatchObject({ depositTiers: gappy });
    const [tierLog] = await policyLogs();
    expect(tierLog).toMatchObject({ changesJson: { depositTiers: { before: DEFAULT_DEPOSIT_TIERS, after: gappy } } });
    expect(await readPolicy()).toMatchObject({ depositTiers: gappy });
    expect((await patchPolicy({ depositTiers: Array.from({ length: 20 }, (_, i) => row(i + 1, i + 1)) })).statusCode).toBe(200);
    expect((await patchPolicy({ depositTiers: [] })).json().data).toMatchObject({ depositTiers: [] });
    expect((await patchPolicy(tier)).statusCode).toBe(200);

    expect((await setEnabled('stripe', true)).statusCode).toBe(200);
    expect((await patchPolicy({ maxAdvanceDays: 31 })).statusCode).toBe(400);
    // Stripe re-holds the card, so the full 30 days is fine while it is the provider.
    const ok30 = await patchPolicy({ maxAdvanceDays: 30 });
    expect(ok30.statusCode, ok30.body).toBe(200);
    expect(ok30.json().data).toEqual({ bookingCutoffHours: 1, modifyCutoffMinutes: 30, cancelCutoffMinutes: 1, maxAdvanceDays: 30, ...tier });
    const log = (await policyLogs()).find((l) => (l.changesJson as Record<string, unknown>).maxAdvanceDays);
    expect(log).toMatchObject({ targetType: 'BOOKING_POLICY', changesJson: { maxAdvanceDays: { before: 21, after: 30 } } });
    // The public branch list still carries the shared values; an old client's per-branch field is ignored.
    const listed = (await app.inject({ method: 'GET', url: '/api/v1/public/branches' })).json().data[0];
    expect(listed).toMatchObject({ maxAdvanceDays: 30, bookingCutoffHours: 1 });
    const oldClient = await app.inject({ method: 'PATCH', url: `/api/v1/admin/branches/${branchId}`, headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN }, payload: { maxAdvanceDays: 7 } });
    expect(oldClient.statusCode).toBe(200);
    expect(oldClient.json().data).not.toHaveProperty('maxAdvanceDays');
    expect((await readPolicy()).maxAdvanceDays).toBe(30);

    const blocked = await setEnabled('paypal', true);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toMatchObject({ code: 'CONFLICT', details: { reason: 'PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED', maxAdvanceDays: 21 } });
    expect(await publicProviders()).toEqual(['stripe']);

    expect((await patchPolicy({ maxAdvanceDays: 21 })).statusCode).toBe(200);
    expect((await setEnabled('paypal', true)).statusCode).toBe(200);
    const raised = await patchPolicy({ maxAdvanceDays: 22 });
    expect(raised.statusCode).toBe(400);
    expect(raised.json().error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED', maxAdvanceDays: 21 } });
    expect((await readPolicy()).maxAdvanceDays).toBe(21);
    // Other fields stay editable while PayPal is on; a patch that changes nothing writes no log.
    expect((await patchPolicy({ modifyCutoffMinutes: 60 })).json().data.modifyCutoffMinutes).toBe(60);
    const before = (await policyLogs()).length;
    expect((await patchPolicy({ maxAdvanceDays: 21, modifyCutoffMinutes: 60 })).statusCode).toBe(200);
    expect(await policyLogs()).toHaveLength(before);
    expect((await patchPolicy({ modifyCutoffMinutes: 30 })).statusCode).toBe(200);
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
