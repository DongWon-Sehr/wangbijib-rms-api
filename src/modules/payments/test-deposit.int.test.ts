import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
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
  adminUsers,
  branchOperatingHours,
  bookingPolicy,
  branches,
  reservationPayments,
  reservations,
  slotDefaults,
} from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { createAdminSession } from '../auth/session.js';
import { calcDepositUsd, calcReauthorizationAmountUsd } from './policy.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
// 2026-12-05 10:00 KST
const NOW = '2026-12-05T01:00:00.000Z';

describe('PAYMENT_TEST_EMAILS deposit override (payment-and-deposit-policy.md 2.1.1)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let payment: FakePaymentAdapter;
  let appSecret: string;
  let manageSecret: string;
  let adminCookie: string;
  let phoneSeq = 0;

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
    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({
        branchId: b!.id,
        dayOfWeek: dow,
        isClosed: false,
        openTime: '11:30:00',
        closeTime: '22:00:00',
      });
    }
    await db.insert(slotDefaults).values([{ branchId: b!.id, slotTime: '18:00:00', capacity: 5 }]);

    clock = new FixedClockAdapter(NOW);
    payment = new FakePaymentAdapter();
    const env = loadEnv({
      ...fixtureEnvSource,
      NODE_ENV: 'test',
      DATABASE_URL: uri,
      CONSOLE_ORIGIN,
      SESSION_COOKIE_NAME: COOKIE_NAME,
      PAYMENT_TEST_EMAILS: ' Owner@Example.com, second@example.com ,third@example.com,',
    });
    appSecret = env.APP_SECRET;
    manageSecret = env.MANAGE_TOKEN_SECRET;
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
        payment,
      },
      logger: false,
    });

    const [admin] = await db
      .insert(adminUsers)
      .values({ email: 'admin@wangbijib.com', name: 'Admin', role: 'ADMIN', approvalStatus: 'APPROVED' })
      .returning();
    const { rawToken } = await createAdminSession(db, {
      userId: admin!.id,
      ip: '127.0.0.1',
      userAgent: 'vitest',
      now: clock.now(),
    });
    adminCookie = `${COOKIE_NAME}=${rawToken}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  // Create + PayPal approve -> CONFIRMED with an AUTHORIZED hold.
  async function book(guestEmail: string, reservedDate: string, pax: number, authorize = true) {
    phoneSeq += 1;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: {
        'x-booking-session': issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken,
        'idempotency-key': randomUUID(),
      },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate,
        slotTime: '18:00',
        pax,
        guestName: 'Test Leader',
        guestEmail,
        guestPhone: `+1415555${String(2000 + phoneSeq)}`,
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'test-token',
      },
    });
    expect(res.statusCode).toBe(201);
    const created = res.json().data;
    if (authorize) {
      const auth = await app.inject({
        method: 'POST',
        url: `/api/v1/public/reservations/${created.reservationCode}/payment/authorize`,
        headers: { 'idempotency-key': randomUUID() },
        payload: { orderId: created.paypal.orderId },
      });
      expect(auth.statusCode).toBe(200);
      expect(auth.json().data.status).toBe('CONFIRMED');
    }
    const [row] = await db.select().from(reservations).where(eq(reservations.reservationCode, created.reservationCode));
    return { created, row: row! };
  }

  const setStatus = (row: typeof reservations.$inferSelect, status: 'NO_SHOW' | 'CANCELLED') =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${row.id}/status`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
      payload: { version: row.version, status },
    });

  it('policy: only listed emails at 9+ pax get the override; reauth never exceeds it', () => {
    const test = { emails: new Set(['owner@example.com']), usd: 2 };
    expect(calcDepositUsd(8, 'owner@example.com', test)).toBe(0);
    expect(calcDepositUsd(9, 'owner@example.com', test)).toBe(2);
    expect(calcDepositUsd(79, 'owner@example.com', test)).toBe(2);
    expect(calcDepositUsd(9, 'other@example.com', test)).toBe(100);
    expect(calcDepositUsd(9, 'owner@example.com')).toBe(100);
    expect(calcReauthorizationAmountUsd(25, 2, 'owner@example.com', test)).toBe(2);
  });

  it('non-matching email keeps the $100 tier hold and PayPal order', async () => {
    const { created } = await book('stranger@example.com', '2026-12-10', 12, false);
    expect(created.depositAmountUsd).toBe(100);
    expect(payment.orders.get(created.paypal.orderId)?.amountUsd).toBe(100);
  });

  it('matching email (case-insensitive) -> $2 hold, $2 PayPal order; no-show captures 100% = $2', async () => {
    const { created, row } = await book('OWNER@example.com', '2026-12-05', 12);
    expect(created.depositAmountUsd).toBe(2);
    expect(payment.orders.get(created.paypal.orderId)?.amountUsd).toBe(2);
    expect(row.depositAmount).toBe('2.00');
    const [pay] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, row.id));
    expect(pay!.authorizedAmount).toBe('2.00');

    clock.set('2026-12-05T09:15:00.000Z'); // 18:15 KST, past the no-show window
    try {
      const res = await setStatus(row, 'NO_SHOW');
      expect(res.statusCode).toBe(200);
      await vi.waitFor(() =>
        expect(payment.capturedIds).toContainEqual({ authorizationId: pay!.authorizationId, amountUsd: 2 }),
      );
    } finally {
      clock.set(NOW);
    }
  });

  it('D-2 cancel captures 50% of the $2 test hold = $1', async () => {
    const { row } = await book('second@example.com', '2026-12-07', 9);
    const [pay] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, row.id));
    const res = await setStatus(row, 'CANCELLED');
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(payment.capturedIds).toContainEqual({ authorizationId: pay!.authorizationId, amountUsd: 1 }),
    );
  });

  it('pax increase keeps the test amount (no re-authorization to the tier price)', async () => {
    const { row } = await book('third@example.com', '2026-12-12', 9);
    const token = issueManageToken(manageSecret, row.id, row.manageTokenVersion);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token}`,
      payload: { version: row.version, pax: 25 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ requiresAdditionalDeposit: false, pax: 25, totalAuthorizedAmountUsd: 2 });
  });
});
