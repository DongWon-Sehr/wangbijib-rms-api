import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { PAYMENT_TTL_MINUTES, PAYMENT_TTL_MS } from '../../config/constants.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  adminUsers,
  branchOperatingHours,
  bookingPolicy,
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  slotDefaults,
} from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { createAdminSession } from '../auth/session.js';
import { processOutboxBatch } from '../notifications/outbox.js';
import { autoVoidVisitedDepositsJob, expirePendingPaymentsJob } from './jobs.js';
import { createPaymentOutboxHandler } from './outbox-handler.js';
import { calcCancelPenaltyRate, calcDepositUsd, calcReauthorizationAmountUsd } from './policy.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';

describe('Stage 4 PayPal deposit lifecycle (unit + PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let paymentAdapter: FakePaymentAdapter;
  let emailAdapter: FakeEmailAdapter;
  let telegramAdapter: FakeTelegramAdapter;
  let eventBus: AppEventBus;
  let adminCookie: string;
  let branchId: string;
  let appSecret: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);

    const [b] = await db
      .insert(branches)
      .values({
        slug: 'myeongdong-central',
        nameI18n: { en: 'Myeongdong Central', ko: '왕비집 명동 중앙점' },
        address: 'Seoul',
        maxPax: 30,
      })
      .returning();
    await db.update(bookingPolicy).set({ bookingCutoffHours: 1 });
    branchId = b!.id;

    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({
        branchId,
        dayOfWeek: dow,
        isClosed: false,
        openTime: '11:30:00',
        closeTime: '22:00:00',
      });
    }
    await db.insert(slotDefaults).values([
      { branchId, slotTime: '18:00:00', capacity: 2 },
      { branchId, slotTime: '19:00:00', capacity: 2 },
    ]);

    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    paymentAdapter = new FakePaymentAdapter();
    emailAdapter = new FakeEmailAdapter();
    telegramAdapter = new FakeTelegramAdapter();
    eventBus = new AppEventBus();

    const env = loadEnv({
      ...fixtureEnvSource,
      NODE_ENV: 'test',
      DATABASE_URL: uri,
      CONSOLE_ORIGIN,
      SESSION_COOKIE_NAME: COOKIE_NAME,
      PAYPAL_WEBHOOK_ID: 'WH-TEST-123',
      EMAIL_DRY_RUN: 'false',
    });
    appSecret = env.APP_SECRET;

    app = await buildApp({
      env,
      db,
      checkDb: async () => true,
      eventBus,
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: emailAdapter,
        telegram: telegramAdapter,
        payment: paymentAdapter,
      },
      logger: false,
    });

    const [admin] = await db
      .insert(adminUsers)
      .values({
        email: 'admin@wangbijib.com',
        name: 'Admin',
        role: 'ADMIN',
        approvalStatus: 'APPROVED',
      })
      .returning();
    const { rawToken } = await createAdminSession(db, {
      userId: admin!.id,
      ip: '127.0.0.1',
      userAgent: 'vitest',
      now: clock.now(),
    });
    adminCookie = `${COOKIE_NAME}=${rawToken}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  // Unpaid holds (PENDING_PAYMENT) and never-confirmed EXPIRED rows are invisible on staff screens.
  async function staffView(code: string, reservedDate: string) {
    const [row] = await db.select().from(reservations).where(eq(reservations.reservationCode, code));
    if (!row) throw new Error(`reservation ${code} not seeded`);
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie: adminCookie } });
    const list = await get(`/api/v1/admin/reservations?search=${code}`);
    const listAll = await get(`/api/v1/admin/reservations?search=${code}&status=PENDING_PAYMENT,EXPIRED`);
    const month = await get(`/api/v1/admin/calendar?view=month&dateFrom=2026-12-01&dateTo=2026-12-31`);
    const day = await get(`/api/v1/admin/calendar?view=day&dateFrom=${reservedDate}&dateTo=${reservedDate}`);
    const detail = await get(`/api/v1/admin/reservations/${row.id}`);
    expect([list.statusCode, listAll.statusCode, month.statusCode, day.statusCode]).toEqual([200, 200, 200, 200]);
    const monthDay = month.json().data.days.find((d: { date: string }) => d.date === reservedDate);
    const dayChips = day.json().data.days.flatMap((d: { slots: Array<{ reservations: Array<{ id: string }> }> }) =>
      d.slots.flatMap((sl) => sl.reservations.map((r) => r.id)),
    );
    return {
      row,
      listed: list.json().data.length,
      listedWithHiddenFilter: listAll.json().data.length,
      monthTeams: monthDay?.totalReservations ?? 0,
      monthBooked: (monthDay?.byBranch ?? []).reduce((n: number, b: { bookedTeams: number }) => n + b.bookedTeams, 0),
      inDayView: dayChips.includes(row.id),
      detailStatus: detail.statusCode,
    };
  }

  it('computes deposit tiers, re-auth amounts, and 4-tier penalty rates accurately', () => {
    expect(calcDepositUsd(8)).toBe(0);
    expect(calcDepositUsd(9)).toBe(100);
    expect(calcDepositUsd(19)).toBe(100);
    expect(calcDepositUsd(20)).toBe(200);
    expect(calcDepositUsd(29)).toBe(200);
    expect(calcDepositUsd(30)).toBe(300);
    expect(calcDepositUsd(79)).toBe(700);
    expect(calcReauthorizationAmountUsd(12, 200)).toBe(200);
    expect(calcReauthorizationAmountUsd(25, 100)).toBe(200);
    expect(calcCancelPenaltyRate('2026-12-10', '2026-12-07')).toBe(0);
    expect(calcCancelPenaltyRate('2026-12-10', '2026-12-08')).toBe(50);
    expect(calcCancelPenaltyRate('2026-12-10', '2026-12-09')).toBe(100);
    expect(calcCancelPenaltyRate('2026-12-10', '2026-12-10')).toBe(100);
  });

  it('creates 9+ guest reservation -> authorizes PayPal order -> admin void & webhook idempotency', async () => {
    const session = issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken;

    // 1. Create 12-guest reservation -> PENDING_PAYMENT + $100 PayPal order
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: { 'x-booking-session': session, 'idempotency-key': randomUUID() },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-10',
        slotTime: '18:00',
        pax: 12,
        guestName: 'Group Leader',
        guestEmail: 'leader@example.com',
        guestPhone: '+14155550111',
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'test-token',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().data;
    expect(created.status).toBe('PENDING_PAYMENT');
    expect(created.manageToken).toBeNull();
    expect(created.depositAmountUsd).toBe(100);
    expect(created.paypal.orderId).toBeTruthy();
    expect(created.paymentExpiresAt).toBe(new Date(clock.now().getTime() + PAYMENT_TTL_MS).toISOString());

    // 1b. The unpaid hold is not visible to staff (list, calendar, detail, mutations).
    const hidden = await staffView(created.reservationCode, '2026-12-10');
    expect(hidden).toMatchObject({
      listed: 0,
      listedWithHiddenFilter: 0,
      monthTeams: 0,
      monthBooked: 0,
      inDayView: false,
      detailStatus: 404,
    });
    const hiddenPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${hidden.row.id}/status`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
      payload: { version: hidden.row.version, status: 'CANCELLED' },
    });
    expect(hiddenPatch.statusCode).toBe(404);
    // The hold still blocks the slot in staff capacity views (effective slots count live holds).
    const slotsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/slots/effective?branchIds=${branchId}&dateFrom=2026-12-10&dateTo=2026-12-10`,
      headers: { cookie: adminCookie },
    });
    expect(slotsRes.statusCode).toBe(200);
    expect(
      slotsRes.json().data[0].slots.find((sl: { slotTime: string }) => sl.slotTime === '18:00').bookedTeams,
    ).toBe(1);

    // 1c. The provider refuses (e.g. no card on the order) -> 422, not 500; a later attempt still works.
    const realAuthorize = paymentAdapter.authorizeOrder;
    paymentAdapter.authorizeOrder = async () => {
      throw new ExternalProviderError('not authorized', 422, true);
    };
    const refused = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${created.reservationCode}/paypal/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: created.paypal.orderId },
    });
    paymentAdapter.authorizeOrder = realAuthorize;
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe('PAYMENT_AUTHORIZATION_FAILED');

    // 2. Authorize PayPal order -> CONFIRMED + AUTHORIZED (1.4.0 path; step 1c above used the deprecated /paypal/ alias)
    const authRes = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${created.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: created.paypal.orderId },
    });
    expect(authRes.statusCode).toBe(200);
    expect(authRes.json().data.status).toBe('CONFIRMED');
    expect(authRes.json().data.depositStatus).toBe('AUTHORIZED');
    expect(paymentAdapter.authorizedOrderIds).toContain(created.paypal.orderId);
    const manage = await app.inject({ method: 'GET', url: `/api/v1/public/manage/${authRes.json().data.manageToken}` });
    expect(manage.statusCode).toBe(200);
    expect(manage.json().data.reservationCode).toBe(created.reservationCode);

    // 2b. Once CONFIRMED it appears on every staff screen.
    expect(await staffView(created.reservationCode, '2026-12-10')).toMatchObject({
      listed: 1,
      monthTeams: 1,
      monthBooked: 1,
      inDayView: true,
      detailStatus: 200,
    });

    // 3. Admin detail shows payment record & depositExpiresAt
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations?search=${created.reservationCode}`,
      headers: { cookie: adminCookie },
    });
    const resId = listRes.json().data[0].id as string;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${resId}`,
      headers: { cookie: adminCookie },
    });
    expect(detailRes.json().data.payments).toHaveLength(1);
    expect(detailRes.json().data.depositExpiresAt).toBeTruthy();
    // The list row carries the same active hold expiry (reservation-api.md 6.4), not null.
    expect(listRes.json().data[0].depositExpiresAt).toBe(detailRes.json().data.depositExpiresAt);

    // 4. Admin Void deposit -> COMPLETED & PayPal voidAuthorization called
    const voidRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${resId}/deposit/void`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
      payload: { reason: 'Guest visited normally' },
    });
    expect(voidRes.statusCode).toBe(200);
    expect(voidRes.json().data.depositProcessing).toBe('COMPLETED');
    expect(paymentAdapter.voidedIds.length).toBeGreaterThanOrEqual(1);

    // 5. PayPal webhook idempotency
    const wh1 = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/paypal',
      payload: { id: 'WH-EVT-1', event_type: 'PAYMENT.AUTHORIZATION.VOIDED', resource: { id: 'FAKE-AUTH-1' } },
    });
    expect(wh1.statusCode).toBe(200);
    expect(wh1.json().duplicate).toBe(false);

    const wh2 = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/paypal',
      payload: { id: 'WH-EVT-1', event_type: 'PAYMENT.AUTHORIZATION.VOIDED', resource: { id: 'FAKE-AUTH-1' } },
    });
    expect(wh2.json().duplicate).toBe(true);
  });

  it('expires overdue PENDING_PAYMENT reservations and auto-voids visited deposits from D+2 00:00 KST', async () => {
    // Seed an expired PENDING_PAYMENT reservation
    await db.insert(reservations).values({
      reservationCode: 'WBJ-EXP001',
      branchId,
      reservedDate: '2026-12-12',
      slotTime: '19:00:00',
      reservedAt: new Date('2026-12-12T10:00:00Z'),
      pax: 10,
      guestName: 'Expired Guest',
      guestEmail: 'expired@example.com',
      guestPhone: '+14155550222',
      guestCountryCode: 'US',
      status: 'PENDING_PAYMENT',
      depositStatus: 'PENDING',
      depositAmount: '100.00',
      pendingExpiresAt: new Date('2026-12-05T00:00:00Z'),
    });

    const expRes = await expirePendingPaymentsJob(db, clock, eventBus);
    expect(expRes.expiredReservations).toBe(1);
    expect(await staffView('WBJ-EXP001', '2026-12-12')).toMatchObject({
      row: { status: 'EXPIRED' },
      listed: 0,
      listedWithHiddenFilter: 0,
      monthTeams: 0,
      inDayView: false,
      detailStatus: 404,
    });

    // Clock is 2026-12-05 10:00 KST: 12-03 (D+2) is released, 12-04 (D+1) is still inside the no-show window.
    for (const [code, reservedDate, authorizationId] of [
      ['WBJ-VIS001', '2026-12-03', 'AUTH-VIS-1'],
      ['WBJ-VIS002', '2026-12-04', 'AUTH-VIS-2'],
    ] as const) {
      const [oldRes] = await db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId,
          reservedDate,
          slotTime: '18:00:00',
          reservedAt: new Date(`${reservedDate}T09:00:00Z`),
          pax: 10,
          guestName: 'Visited Guest',
          guestEmail: 'visited@example.com',
          guestPhone: '+14155550333',
          guestCountryCode: 'US',
          status: 'CONFIRMED',
          depositStatus: 'AUTHORIZED',
          depositAmount: '100.00',
        })
        .returning();

      await db.insert(reservationPayments).values({
        reservationId: oldRes!.id,
        provider: 'paypal',
        paymentKind: 'INITIAL',
        orderId: `ORD-${authorizationId}`,
        authorizationId,
        authorizedAmount: '100.00',
        currency: 'USD',
        status: 'AUTHORIZED',
        authorizedAt: new Date('2026-11-28T00:00:00Z'),
      });
    }

    const outboxDeps = {
      db,
      email: emailAdapter,
      telegram: telegramAdapter,
      eventBus,
      clock,
      paymentJobHandler: createPaymentOutboxHandler(db, paymentAdapter, eventBus, clock),
    };
    const count = await autoVoidVisitedDepositsJob(db, clock, outboxDeps);
    expect(count).toBe(1);
    await processOutboxBatch(outboxDeps, 10);
    expect(paymentAdapter.voidedIds).toContain('AUTH-VIS-1');
    expect(paymentAdapter.voidedIds).not.toContain('AUTH-VIS-2');
  });

  it(`uses the ${PAYMENT_TTL_MINUTES}-minute TTL; approval after expiry -> 409 without PayPal authorize, void job or mail`, async () => {
    expect(PAYMENT_TTL_MINUTES).toBe(10);
    const start = clock.now();
    const create = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/public/reservations',
        headers: {
          'x-booking-session': issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken,
          'idempotency-key': randomUUID(),
        },
        payload: {
          branchSlug: 'myeongdong-central',
          reservedDate: '2026-12-11',
          slotTime: '18:00',
          pax: 12,
          guestName: 'Late Leader',
          guestEmail: email,
          guestPhone: '+14155550112',
          policyAgreed: true,
          policyVersion: '2026-12-v1',
          turnstileToken: 'test-token',
        },
      });
    try {
      const created = (await create('late-ttl@example.com')).json().data;
      expect(created.paymentExpiresAt).toBe(new Date(start.getTime() + PAYMENT_TTL_MS).toISOString());

      // One second before the deadline the expiry job leaves it alone.
      clock.set(new Date(start.getTime() + PAYMENT_TTL_MS - 1000));
      expect((await expirePendingPaymentsJob(db, clock, eventBus)).expiredReservations).toBe(0);

      clock.set(new Date(start.getTime() + PAYMENT_TTL_MS));
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/public/reservations/${created.reservationCode}/paypal/authorize`,
        headers: { 'idempotency-key': randomUUID() },
        payload: { orderId: created.paypal.orderId },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
      expect(paymentAdapter.authorizedOrderIds).not.toContain(created.paypal.orderId);

      const [r] = await db.select().from(reservations).where(eq(reservations.reservationCode, created.reservationCode));
      expect(r).toMatchObject({ status: 'EXPIRED', depositStatus: 'EXPIRED', pendingExpiresAt: null });
      const [p] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, r!.id));
      expect(p).toMatchObject({ status: 'EXPIRED', authorizationId: null });
      const jobs = await db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, r!.id));
      expect(jobs.filter((j) => j.jobType === 'PAYPAL_VOID')).toHaveLength(0);
      expect(
        jobs.filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'PAYMENT_EXPIRED_VOIDED'),
      ).toHaveLength(0);
      const logs = await db.select().from(activityLogs).where(eq(activityLogs.targetId, p!.id));
      expect(logs.map((l) => l.action)).toContain('PAYMENT_EXPIRE');
    } finally {
      clock.set(start);
    }
  });
});
