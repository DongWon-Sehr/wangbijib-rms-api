import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  bookingPolicy,
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  slotDefaults,
} from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { createAdminSession } from '../auth/session.js';
import { NINE_PLUS_DEPOSIT_TIERS } from '../../test-support/harness.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
// 2026-12-05 10:00 KST
const NOW = '2026-12-05T01:00:00.000Z';

describe('Public manage deposit re-authorization (PATCH Case B + authorize-additional)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let payment: FakePaymentAdapter;
  let branchId: string;
  let manageSecret: string;
  let appSecret: string;
  let adminCookie: string;
  let seq = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    // These cases pin the 9+ tiers (8 = no deposit): no 5-8 tier.
    await db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });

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
      { branchId, slotTime: '18:00:00', capacity: 5 },
      { branchId, slotTime: '19:00:00', capacity: 5 },
      { branchId, slotTime: '20:00:00', capacity: 1 },
    ]);

    clock = new FixedClockAdapter(NOW);
    payment = new FakePaymentAdapter();
    const env = loadEnv({
      ...fixtureEnvSource,
      NODE_ENV: 'test',
      DATABASE_URL: uri,
      CONSOLE_ORIGIN,
      SESSION_COOKIE_NAME: COOKIE_NAME,
      EMAIL_DRY_RUN: 'false',
    });
    manageSecret = env.MANAGE_TOKEN_SECRET;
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

  beforeEach(() => {
    clock.set(NOW);
  });

  async function seed(opts: {
    reservedDate: string;
    slotTime?: string;
    pax: number;
    depositUsd?: number;
    expiresAt?: string;
  }) {
    seq += 1;
    const deposit = opts.depositUsd ?? 0;
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-T${String(seq).padStart(5, '0')}`,
        branchId,
        reservedDate: opts.reservedDate,
        slotTime: `${opts.slotTime ?? '18:00'}:00`,
        reservedAt: new Date(),
        pax: opts.pax,
        guestName: `Guest ${seq}`,
        guestEmail: `guest${seq}@example.com`,
        guestPhone: `+1415555${String(1000 + seq)}`,
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus: deposit ? 'AUTHORIZED' : 'NA',
        depositAmount: deposit.toFixed(2),
      })
      .returning();
    let paymentId: string | null = null;
    if (deposit) {
      const [p] = await db
        .insert(reservationPayments)
        .values({
          reservationId: r!.id,
          paymentKind: 'INITIAL',
          orderId: `ORD-SEED-${seq}`,
          authorizationId: `AUTH-SEED-${seq}`,
          authorizedAmount: deposit.toFixed(2),
          status: 'AUTHORIZED',
          authorizedAt: new Date('2026-12-01T00:00:00Z'),
          expiresAt: new Date(opts.expiresAt ?? '2026-12-30T00:00:00Z'),
        })
        .returning();
      paymentId = p!.id;
    }
    return { id: r!.id, token: issueManageToken(manageSecret, r!.id, 1), paymentId };
  }

  const patch = (token: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload });
  // `paypal` = the pre-1.4.0 path, removed in 1.4.1.
  const authorizeAdditional = (token: string, orderId: string, key = randomUUID(), via: 'payment' | 'paypal' = 'payment') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token}/${via}/authorize-additional`,
      headers: { 'idempotency-key': key },
      payload: { orderId },
    });
  const getManage = (token: string) => app.inject({ method: 'GET', url: `/api/v1/public/manage/${token}` });
  const paymentsOf = (reservationId: string) =>
    db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, reservationId));
  const reservationRow = async (id: string) =>
    (await db.select().from(reservations).where(eq(reservations.id, id)))[0]!;
  const guestLogs = (id: string, action: string) =>
    db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.targetId, id), eq(activityLogs.action, action), eq(activityLogs.actorType, 'GUEST')));

  it('GET exposes active hold, payments history and cancellationPreview for an AUTHORIZED booking', async () => {
    const s = await seed({ reservedDate: '2026-12-07', pax: 22, depositUsd: 200 });
    const res = await getManage(s.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      depositStatus: 'AUTHORIZED',
      totalAuthorizedAmountUsd: 200,
      depositExpiresAt: '2026-12-30T00:00:00.000Z',
      payments: [{ paymentKind: 'INITIAL', authorizedAmountUsd: 200, status: 'AUTHORIZED' }],
      cancellationPreview: { tier: 'D2', penaltyRate: 50, penaltyAmountUsd: 100, releaseAmountUsd: 100 },
    });

    const noDeposit = await seed({ reservedDate: '2026-12-07', pax: 4 });
    const plain = (await getManage(noDeposit.token)).json().data;
    expect(plain).toMatchObject({ totalAuthorizedAmountUsd: 0, payments: [], cancellationPreview: null });
  });

  it('lets existing 9+ bookings edit notes/email and shrink pax without touching the hold (Case A)', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100 });

    const notes = await patch(s.token, { version: 1, notes: 'Vegetarian x2' });
    expect(notes.statusCode).toBe(200);
    expect(notes.json().data).toMatchObject({
      requiresAdditionalDeposit: false,
      version: 2,
      notes: 'Vegetarian x2',
      depositStatus: 'AUTHORIZED',
      totalAuthorizedAmountUsd: 100,
    });

    const sameTier = await patch(s.token, { version: 2, pax: 15 });
    expect(sameTier.json().data).toMatchObject({ requiresAdditionalDeposit: false, pax: 15 });

    const shrink = await patch(s.token, { version: 3, pax: 6 });
    expect(shrink.statusCode).toBe(200);
    expect(shrink.json().data).toMatchObject({
      requiresAdditionalDeposit: false,
      pax: 6,
      depositStatus: 'AUTHORIZED',
      totalAuthorizedAmountUsd: 100,
    });
    // Re-growing within the original hold needs no new authorization.
    const regrow = await patch(s.token, { version: 4, pax: 19 });
    expect(regrow.json().data.requiresAdditionalDeposit).toBe(false);

    const email = await patch(s.token, { version: 5, guestEmail: 'Group.Lead@Example.com' });
    expect(email.statusCode).toBe(200);
    expect(email.json().data.manageToken).toBeTruthy();
    expect(email.json().data.guestEmail).toBe('group.lead@example.com');

    const pays = await paymentsOf(s.id);
    expect(pays).toHaveLength(1);
    expect(pays[0]!.status).toBe('AUTHORIZED');
    expect(payment.voidedIds).not.toContain(pays[0]!.authorizationId);

    const logs = await guestLogs(s.id, 'RESERVATION_UPDATE');
    expect(logs).toHaveLength(5);
    expect(logs.map((l) => l.details)).toContain('Guest self-service email change');
    expect(logs.find((l) => l.details === 'Guest self-service email change')!.changesJson).toMatchObject({
      guestEmail: { after: 'group.lead@example.com' },
    });
  });

  it('pax tier increase: Case B order, pending replacement, then authorize-additional swaps the hold', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100 });

    const first = await patch(s.token, { version: 1, pax: 22, notes: 'Bigger group' });
    expect(first.statusCode).toBe(200);
    const caseB = first.json().data;
    expect(caseB).toMatchObject({
      requiresAdditionalDeposit: true,
      reauthorizationReason: 'PAX_INCREASE',
      currentAuthorizedTotalUsd: 100,
      newDepositAmountUsd: 200,
      paymentExpiresAt: '2026-12-05T01:10:00.000Z',
      pendingChanges: { reservedDate: '2026-12-10', slotTime: '18:00', pax: 22, notes: 'Bigger group' },
      paypal: { currency: 'USD', amount: '200.00' },
    });
    // Reservation untouched until authorization.
    expect(await reservationRow(s.id)).toMatchObject({ pax: 12, version: 1, notes: null });

    // A second request replaces the pending order (one pending INCREMENTAL per reservation).
    const second = await patch(s.token, { version: 1, pax: 25 });
    expect(second.json().data).toMatchObject({ newDepositAmountUsd: 200, pendingChanges: { pax: 25 } });
    const pending = await paymentsOf(s.id);
    const firstRow = pending.find((p) => p.orderId === caseB.paypal.orderId)!;
    const secondRow = pending.find((p) => p.orderId === second.json().data.paypal.orderId)!;
    expect(firstRow.status).toBe('EXPIRED');
    expect(secondRow).toMatchObject({ status: 'CREATED', paymentKind: 'INCREMENTAL', baseVersion: 1, authorizedAmount: '200.00' });

    const stale = await authorizeAdditional(s.token, caseB.paypal.orderId);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');

    const key = randomUUID();
    const ok = await authorizeAdditional(s.token, second.json().data.paypal.orderId, key);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({
      status: 'CONFIRMED',
      pax: 25,
      reservedDate: '2026-12-10',
      slotTime: '18:00',
      depositStatus: 'AUTHORIZED',
      totalAuthorizedAmountUsd: 200,
    });
    const replay = await authorizeAdditional(s.token, second.json().data.paypal.orderId, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.pax).toBe(25);
    // The pre-1.4.0 /paypal/ path is gone (release 2).
    expect((await authorizeAdditional(s.token, second.json().data.paypal.orderId, key, 'paypal')).statusCode).toBe(404);

    expect(await reservationRow(s.id)).toMatchObject({
      pax: 25,
      version: 2,
      depositStatus: 'AUTHORIZED',
      depositAmount: '200.00',
    });
    const voidJobs = await db
      .select()
      .from(outboxJobs)
      .where(and(eq(outboxJobs.paymentId, s.paymentId!), eq(outboxJobs.jobType, 'PAYMENT_VOID')));
    expect(voidJobs).toHaveLength(1);
    expect(voidJobs[0]!.payloadJson).toMatchObject({ keepReservationStatus: true });
    await vi.waitFor(async () => {
      const old = (await paymentsOf(s.id)).find((p) => p.id === s.paymentId)!;
      expect(old.status).toBe('VOIDED');
    });
    expect(payment.voidedIds).toContain('AUTH-SEED-' + (seq).toString());

    // PayPal VOIDED webhook for the replaced hold must not flip the reservation's deposit status.
    await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/paypal',
      payload: { id: `WH-${randomUUID()}`, event_type: 'PAYMENT.AUTHORIZATION.VOIDED', resource: { id: `AUTH-SEED-${seq}` } },
    });
    expect((await reservationRow(s.id)).depositStatus).toBe('AUTHORIZED');

    const detail = (await getManage(s.token)).json().data;
    expect(detail.totalAuthorizedAmountUsd).toBe(200);
    expect(detail.payments.map((p: { status: string }) => p.status)).toEqual(['VOIDED', 'AUTHORIZED']);

    const logs = await guestLogs(s.id, 'RESERVATION_UPDATE');
    expect(logs).toHaveLength(1);
    expect(logs[0]!.changesJson).toMatchObject({ pax: { before: 12, after: 25 }, deposit: { before: 100, after: 200 } });
  });

  it('concurrent re-authorization PATCHes are serialized: both succeed, exactly one pending order remains', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100 });
    const results = await Promise.all([
      patch(s.token, { version: 1, pax: 22 }),
      patch(s.token, { version: 1, pax: 25 }),
      patch(s.token, { version: 1, pax: 28 }),
    ]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const incremental = (await paymentsOf(s.id)).filter((p) => p.paymentKind === 'INCREMENTAL');
    expect(incremental).toHaveLength(3);
    expect(incremental.filter((p) => p.status === 'CREATED')).toHaveLength(1);
    expect(incremental.filter((p) => p.status === 'EXPIRED')).toHaveLength(2);
  });

  it('8 -> 9+ increase on a no-deposit booking requires a first authorization', async () => {
    const s = await seed({ reservedDate: '2026-12-11', pax: 6 });
    const res = await patch(s.token, { version: 1, pax: 10 });
    expect(res.json().data).toMatchObject({
      requiresAdditionalDeposit: true,
      reauthorizationReason: 'PAX_INCREASE',
      currentAuthorizedTotalUsd: 0,
      newDepositAmountUsd: 100,
    });
    const ok = await authorizeAdditional(s.token, res.json().data.paypal.orderId);
    expect(ok.statusCode).toBe(200);
    expect(await reservationRow(s.id)).toMatchObject({ pax: 10, depositStatus: 'AUTHORIZED', depositAmount: '100.00' });
    const jobs = await db
      .select()
      .from(outboxJobs)
      .where(and(eq(outboxJobs.reservationId, s.id), eq(outboxJobs.jobType, 'PAYMENT_VOID')));
    expect(jobs).toHaveLength(0);
  });

  it('date postponement beyond hold validity triggers DATE_EXPIRY / BOTH, within validity applies immediately', async () => {
    // Hold expires 2026-12-13T20:00Z; (D + 2d) 04:00 KST must be <= expiry.
    const expiresAt = '2026-12-13T20:00:00Z';
    const within = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100, expiresAt });
    // 2026-12-11 + 2d = 12-13 04:00 KST = 12-12T19:00Z <= expiry
    const ok = await patch(within.token, { version: 1, reservedDate: '2026-12-11' });
    expect(ok.json().data).toMatchObject({ requiresAdditionalDeposit: false, reservedDate: '2026-12-11' });
    // 2026-12-12 + 2d = 12-14 04:00 KST = 12-13T19:00Z <= expiry (boundary still fits)
    const edge = await patch(within.token, { version: 2, reservedDate: '2026-12-12' });
    expect(edge.json().data.requiresAdditionalDeposit).toBe(false);

    const s = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100, expiresAt: '2026-12-13T18:59:59Z' });
    const expiry = await patch(s.token, { version: 1, reservedDate: '2026-12-12', pax: 6 });
    expect(expiry.json().data).toMatchObject({
      requiresAdditionalDeposit: true,
      reauthorizationReason: 'DATE_EXPIRY',
      currentAuthorizedTotalUsd: 100,
      newDepositAmountUsd: 100, // never reduced on shrink
      pendingChanges: { reservedDate: '2026-12-12', pax: 6 },
    });
    const both = await patch(s.token, { version: 1, reservedDate: '2026-12-12', pax: 22 });
    expect(both.json().data).toMatchObject({ reauthorizationReason: 'BOTH', newDepositAmountUsd: 200 });

    const confirmed = await authorizeAdditional(s.token, both.json().data.paypal.orderId);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().data).toMatchObject({ reservedDate: '2026-12-12', pax: 22, totalAuthorizedAmountUsd: 200 });
    expect(confirmed.json().data.depositExpiresAt).not.toBe('2026-12-13T18:59:59.000Z');
  });

  it('blocks date changes inside the D-2 KST penalty window (MODIFY_RESTRICTED_PENALTY_WINDOW) at the day boundary', async () => {
    const s = await seed({ reservedDate: '2026-12-08', pax: 12, depositUsd: 100 });

    // 2026-12-05 23:59 KST: D-3 -> date change allowed
    clock.set('2026-12-05T14:59:00Z');
    const allowed = await patch(s.token, { version: 1, reservedDate: '2026-12-09' });
    expect(allowed.statusCode).toBe(200);
    // Move back so the next checks are against reservedDate 12-08
    const back = await patch(s.token, { version: 2, reservedDate: '2026-12-08' });
    expect(back.statusCode).toBe(200);

    // 2026-12-06 00:00 KST: D-2 -> blocked
    clock.set('2026-12-05T15:00:00Z');
    const blocked = await patch(s.token, { version: 3, reservedDate: '2026-12-09' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('MODIFY_RESTRICTED_PENALTY_WINDOW');

    // Same-day time change, notes, shrink and tier increase remain allowed.
    const time = await patch(s.token, { version: 3, slotTime: '19:00', notes: 'late' });
    expect(time.json().data).toMatchObject({ requiresAdditionalDeposit: false, slotTime: '19:00' });
    const shrink = await patch(s.token, { version: 4, pax: 9 });
    expect(shrink.json().data.requiresAdditionalDeposit).toBe(false);
    const grow = await patch(s.token, { version: 5, pax: 22 });
    expect(grow.json().data).toMatchObject({ requiresAdditionalDeposit: true, reauthorizationReason: 'PAX_INCREASE' });

    // No-deposit bookings are not restricted.
    const plain = await seed({ reservedDate: '2026-12-07', pax: 4 });
    const plainMove = await patch(plain.token, { version: 1, reservedDate: '2026-12-09' });
    expect(plainMove.statusCode).toBe(200);
  });

  it('legacy Squarespace deposit: a change that needs a new deposit is refused with LEGACY_CHANGE_CONTACT_STORE', async () => {
    const s = await seed({ reservedDate: '2026-12-15', pax: 12 });
    await db.update(reservations).set({ depositStatus: 'CAPTURED', depositAmount: '100.00' }).where(eq(reservations.id, s.id));
    await db.insert(reservationPayments).values({
      reservationId: s.id,
      provider: 'legacy_squarespace',
      paymentKind: 'INITIAL',
      authorizedAmount: '100.00',
      capturedAmount: '100.00',
      status: 'CAPTURED',
    });
    const grow = await patch(s.token, { version: 1, pax: 22 });
    expect(grow.statusCode).toBe(409);
    expect(grow.json().error.code).toBe('LEGACY_CHANGE_CONTACT_STORE');
    expect((await paymentsOf(s.id)).filter((p) => p.paymentKind === 'INCREMENTAL')).toHaveLength(0);
    // No new deposit needed: shrinking, moving the date and notes still work.
    const shrink = await patch(s.token, { version: 1, pax: 10, reservedDate: '2026-12-16', notes: 'legacy ok' });
    expect(shrink.statusCode).toBe(200);
    expect(shrink.json().data.requiresAdditionalDeposit).toBe(false);
    expect(await reservationRow(s.id)).toMatchObject({ pax: 10, depositStatus: 'CAPTURED' });
    // Guest cancel makes no provider call for it.
    const before = payment.voidedIds.length + payment.capturedIds.length;
    const cancel = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${s.token}/cancel`,
      headers: { 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(cancel.statusCode).toBe(200);
    expect(payment.voidedIds.length + payment.capturedIds.length).toBe(before);
  });

  it('PayPal on, visit past 21 days: a change that needs a new deposit is refused (DEPOSIT_CHANGE_CONTACT_STORE); a same-date change still works after the window shrank', async () => {
    // Booked 25 days ahead while Stripe allowed a 30-day window; then the window went to 21 and PayPal came on.
    const s = await seed({ reservedDate: '2026-12-30', pax: 6 });
    await db.update(bookingPolicy).set({ maxAdvanceDays: 21 });
    // Manage page slot lookup: the manage token opens the booking's own date only; anonymous or other dates stay out of range.
    const session = issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken;
    const avail = (date: string, manageToken?: string) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/public/branches/myeongdong-central/availability?date=${date}&pax=6`,
        headers: { 'x-booking-session': session, ...(manageToken ? { 'x-manage-token': manageToken } : {}) },
      });
    const own = await avail('2026-12-30', s.token);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().data.slots.length).toBeGreaterThan(0);
    expect((await avail('2026-12-30')).json().error.code).toBe('DATE_OUT_OF_RANGE');
    expect((await avail('2026-12-29', s.token)).json().error.code).toBe('DATE_OUT_OF_RANGE');
    expect((await avail('2026-12-30', `${s.token}x`)).json().error.code).toBe('DATE_OUT_OF_RANGE');
    // A date move out of the window that would also need a new hold reports the range first.
    const growMoved = await patch(s.token, { version: 1, pax: 12, reservedDate: '2026-12-29' });
    expect(growMoved.json().error.code).toBe('DATE_OUT_OF_RANGE');
    const grow = await patch(s.token, { version: 1, pax: 12 });
    expect(grow.statusCode, grow.body).toBe(409);
    expect(grow.json().error.code).toBe('DEPOSIT_CHANGE_CONTACT_STORE');
    expect(await reservationRow(s.id)).toMatchObject({ pax: 6, version: 1 });
    expect(await paymentsOf(s.id)).toHaveLength(0);
    // No new deposit and the date stays: allowed even though the visit is beyond today's 21-day window.
    const small = await patch(s.token, { version: 1, pax: 7 });
    expect(small.statusCode, small.body).toBe(200);
    expect(await reservationRow(s.id)).toMatchObject({ pax: 7 });
    // Moving to another date beyond the window is still out of range.
    const moved = await patch(s.token, { version: 2, reservedDate: '2026-12-29' });
    expect(moved.json().error.code).toBe('DATE_OUT_OF_RANGE');
  });

  it('rejects email changes combined with re-authorization, and maps createOrder failures to 502', async () => {
    const s = await seed({ reservedDate: '2026-12-12', pax: 12, depositUsd: 100 });
    const mixed = await patch(s.token, { version: 1, pax: 22, guestEmail: 'new@example.com' });
    expect(mixed.statusCode).toBe(400);
    expect(mixed.json().error.code).toBe('VALIDATION_ERROR');

    payment.failNext = new Error('paypal down');
    const fail = await patch(s.token, { version: 1, pax: 22 });
    expect(fail.statusCode).toBe(502);
    expect(fail.json().error.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect((await paymentsOf(s.id)).filter((p) => p.paymentKind === 'INCREMENTAL')).toHaveLength(0);
  });

  it('authorize-additional: TTL expiry rejects before PayPal authorize, failure marks FAILED, version change -> 409', async () => {
    const s = await seed({ reservedDate: '2026-12-13', pax: 12, depositUsd: 100 });

    const b1 = (await patch(s.token, { version: 1, pax: 22 })).json().data;
    clock.set('2026-12-05T01:16:00Z');
    const ttl = await authorizeAdditional(s.token, b1.paypal.orderId);
    expect(ttl.statusCode).toBe(409);
    expect(ttl.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
    expect(payment.authorizedOrderIds).not.toContain(b1.paypal.orderId);
    expect((await paymentsOf(s.id)).find((p) => p.orderId === b1.paypal.orderId)!.status).toBe('EXPIRED');
    expect(await reservationRow(s.id)).toMatchObject({ pax: 12, version: 1, depositStatus: 'AUTHORIZED' });
    expect((await paymentsOf(s.id)).find((p) => p.id === s.paymentId)!.status).toBe('AUTHORIZED');

    const b2 = (await patch(s.token, { version: 1, pax: 22 })).json().data;
    // A timeout may have authorized at PayPal anyway: the order stays CREATED so a retry (or the late webhook) settles it.
    payment.failNext = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const timedOut = await authorizeAdditional(s.token, b2.paypal.orderId);
    expect(timedOut.statusCode).toBe(500);
    expect((await paymentsOf(s.id)).find((p) => p.orderId === b2.paypal.orderId)!.status).toBe('CREATED');
    payment.failNext = new ExternalProviderError('INSTRUMENT_DECLINED', 422, true);
    const declined = await authorizeAdditional(s.token, b2.paypal.orderId);
    expect(declined.statusCode).toBe(422);
    expect(declined.json().error.code).toBe('PAYMENT_AUTHORIZATION_FAILED');
    expect((await paymentsOf(s.id)).find((p) => p.orderId === b2.paypal.orderId)!.status).toBe('FAILED');

    const b3 = (await patch(s.token, { version: 1, pax: 22 })).json().data;
    const notes = await patch(s.token, { version: 1, notes: 'changed meanwhile' });
    expect(notes.statusCode).toBe(200);
    expect((await paymentsOf(s.id)).find((p) => p.orderId === b3.paypal.orderId)!.status).toBe('EXPIRED');
    const conflict = await authorizeAdditional(s.token, b3.paypal.orderId);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('VERSION_CONFLICT');
    expect((await reservationRow(s.id)).pax).toBe(12);
  });

  it('authorize-additional: target slot filled while paying -> 409 SLOT_FULL, new hold voided, original kept', async () => {
    const s = await seed({ reservedDate: '2026-12-14', pax: 12, depositUsd: 100 });
    const b = (await patch(s.token, { version: 1, pax: 22, slotTime: '20:00' })).json().data;
    expect(b.pendingChanges.slotTime).toBe('20:00');
    await seed({ reservedDate: '2026-12-14', slotTime: '20:00', pax: 2 }); // capacity 1 now taken

    const res = await authorizeAdditional(s.token, b.paypal.orderId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('SLOT_FULL');
    await vi.waitFor(async () => {
      const row = (await paymentsOf(s.id)).find((p) => p.orderId === b.paypal.orderId)!;
      expect(row.status).toBe('VOIDED');
    });
    expect(await reservationRow(s.id)).toMatchObject({ pax: 12, slotTime: '18:00:00', depositStatus: 'AUTHORIZED' });
    expect((await paymentsOf(s.id)).find((p) => p.id === s.paymentId)!.status).toBe('AUTHORIZED');
  });

  it('writes GUEST activity logs for public create and self-cancel, surfaced in the console activity feed', async () => {
    const session = issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: { 'x-booking-session': session, 'idempotency-key': randomUUID() },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-15',
        slotTime: '18:00',
        pax: 4,
        guestName: 'Feed Guest',
        guestEmail: 'feed@example.com',
        guestPhone: '+14155559999',
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'ok',
      },
    });
    expect(created.statusCode).toBe(201);
    const [row] = await db
      .select()
      .from(reservations)
      .where(eq(reservations.reservationCode, created.json().data.reservationCode));
    expect(await guestLogs(row!.id, 'RESERVATION_CREATE')).toHaveLength(1);

    const token = issueManageToken(manageSecret, row!.id, 1);
    const cancel = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token}/cancel`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { reason: 'Plans changed' },
    });
    expect(cancel.statusCode).toBe(200);
    const cancelLogs = await guestLogs(row!.id, 'RESERVATION_CANCEL');
    expect(cancelLogs).toHaveLength(1);
    expect(cancelLogs[0]!.details).toBe('Plans changed');

    const feed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications/activity?limit=50',
      headers: { cookie: adminCookie },
    });
    expect(feed.statusCode).toBe(200);
    const mine = feed
      .json()
      .data.items.filter((i: { reservationId: string }) => i.reservationId === row!.id);
    expect(mine.map((i: { changeType: string; actorType: string }) => `${i.changeType}:${i.actorType}`).sort()).toEqual([
      'CANCELLED:GUEST',
      'CREATED:GUEST',
    ]);
  });

  const cancel = (token: string, key = randomUUID(), reason?: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token}/cancel`,
      headers: { 'idempotency-key': key },
      payload: reason ? { reason } : {},
    });
  const jobsOf = (reservationId: string) =>
    db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, reservationId));

  // Visit 2026-12-10 18:00 KST (09:00Z), hold $200, cancel cutoff 1 minute.
  it.each([
    { label: 'D-3 23:59 KST -> 0% Void', at: '2026-12-07T14:59:00Z', tier: 'D3_OR_EARLIER', rate: 0 },
    { label: 'D-2 00:00 KST -> 50% partial capture', at: '2026-12-07T15:00:00Z', tier: 'D2', rate: 50 },
    { label: 'D-2 23:59 KST -> 50% partial capture', at: '2026-12-08T14:59:00Z', tier: 'D2', rate: 50 },
    { label: 'D-1 00:00 KST -> 100% capture', at: '2026-12-08T15:00:00Z', tier: 'D1', rate: 100 },
    { label: 'same day, 1 min before cutoff -> 100% capture', at: '2026-12-10T08:59:00Z', tier: 'SAME_DAY', rate: 100 },
  ])('self-cancel with deposit: $label', async ({ at, tier, rate }) => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 22, depositUsd: 200 });
    clock.set(at);

    const preview = (await getManage(s.token)).json().data.cancellationPreview;
    expect(preview).toMatchObject({ tier, penaltyRate: rate, penaltyAmountUsd: rate * 2, releaseAmountUsd: 200 - rate * 2 });

    const key = randomUUID();
    const res = await cancel(s.token, key, 'Trip cancelled');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: 'CANCELLED',
      depositStatus: rate === 0 ? 'VOIDED' : 'CAPTURED',
      penaltyRate: rate,
      capturedAmountUsd: preview.penaltyAmountUsd,
      releasedAmountUsd: preview.releaseAmountUsd,
      depositProcessing: 'COMPLETED',
    });

    const pay = (await paymentsOf(s.id)).find((p) => p.id === s.paymentId)!;
    const jobs = await jobsOf(s.id);
    if (rate === 0) {
      expect(pay.status).toBe('VOIDED');
      expect(payment.voidedIds).toContain(pay.authorizationId);
      expect(jobs.filter((j) => j.jobType === 'PAYMENT_VOID')).toHaveLength(1);
      expect(jobs.filter((j) => j.jobType === 'PAYMENT_CAPTURE')).toHaveLength(0);
    } else {
      expect(pay).toMatchObject({
        status: 'CAPTURED',
        capturedAmount: (rate * 2).toFixed(2),
        penaltyRate: rate,
        captureReason: rate === 50 ? 'LATE_CANCEL_50' : 'LATE_CANCEL_100',
      });
      expect(payment.capturedIds).toContainEqual({ authorizationId: pay.authorizationId, amountUsd: rate * 2 });
      const capture = jobs.filter((j) => j.jobType === 'PAYMENT_CAPTURE');
      expect(capture).toHaveLength(1);
      expect(capture[0]!).toMatchObject({ status: 'DONE', requestKey: `capture:${s.paymentId}` });
    }
    expect((await reservationRow(s.id)).status).toBe('CANCELLED');

    const mailCodes = (await jobsOf(s.id))
      .filter((j) => j.jobType === 'EMAIL_SEND')
      .map((j) => j.payloadJson as { systemTemplateCode: string; html: string });
    const mail = mailCodes.find((m) => m.systemTemplateCode === 'BOOKING_CANCELLED');
    expect(mail?.html).not.toMatch(/released|charged|Cancellation fee/);
    // notification policy: the deposit result follows the provider's success (void DEPOSIT_VOIDED, capture DEPOSIT_CAPTURED).
    expect(mailCodes.map((m) => m.systemTemplateCode).sort()).toEqual(
      ['BOOKING_CANCELLED', rate === 0 ? 'DEPOSIT_VOIDED' : 'DEPOSIT_CAPTURED'],
    );

    const logs = await guestLogs(s.id, 'RESERVATION_CANCEL');
    expect(logs).toHaveLength(1);
    expect(logs[0]!.changesJson).toMatchObject({
      deposit: { penaltyRate: rate, capturedAmountUsd: rate * 2, releasedAmountUsd: 200 - rate * 2 },
    });

    // Idempotent replay returns the cached body without a second PayPal job; a new key is rejected.
    const replay = await cancel(s.token, key, 'Trip cancelled');
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(res.json());
    expect((await jobsOf(s.id)).filter((j) => j.jobType.startsWith('PAYMENT_'))).toHaveLength(1);
    const again = await cancel(s.token);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('ALREADY_CANCELLED');
  });

  it('self-cancel with deposit: cutoff exceeded keeps the hold untouched', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 22, depositUsd: 200 });
    clock.set('2026-12-10T08:59:01Z');
    const res = await cancel(s.token);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CUTOFF_EXCEEDED');
    expect((await paymentsOf(s.id))[0]!.status).toBe('AUTHORIZED');
    expect((await jobsOf(s.id)).filter((j) => j.jobType.startsWith('PAYMENT_'))).toHaveLength(0);
  });

  it('self-cancel with deposit: a failed 0% void sends no DEPOSIT_VOIDED', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 22, depositUsd: 200 });
    clock.set('2026-12-07T03:00:00Z'); // D-3 -> 0%
    const spy = vi.spyOn(payment, 'voidAuthorization').mockRejectedValueOnce(new Error('PayPal 503'));
    const res = await cancel(s.token);
    spy.mockRestore();
    expect(res.json().data).toMatchObject({ status: 'CANCELLED', penaltyRate: 0, depositProcessing: 'RETRYING' });
    const mails = (await jobsOf(s.id))
      .filter((j) => j.jobType === 'EMAIL_SEND')
      .map((j) => (j.payloadJson as { systemTemplateCode: string }).systemTemplateCode);
    expect(mails).toEqual(['BOOKING_CANCELLED']);
  });

  it('self-cancel with deposit: PayPal failure still cancels, reports RETRYING and expires pending replacement orders', async () => {
    const s = await seed({ reservedDate: '2026-12-10', pax: 12, depositUsd: 100 });
    clock.set('2026-12-08T03:00:00Z'); // D-2 -> 50%
    const pending = (await patch(s.token, { version: 1, pax: 22 })).json().data;
    const spy = vi.spyOn(payment, 'captureAuthorization').mockRejectedValueOnce(new Error('PayPal 503'));

    const res = await cancel(s.token);
    spy.mockRestore();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: 'CANCELLED',
      depositStatus: 'AUTHORIZED',
      penaltyRate: 50,
      capturedAmountUsd: 50,
      releasedAmountUsd: 50,
      depositProcessing: 'RETRYING',
    });
    const pays = await paymentsOf(s.id);
    expect(pays.find((p) => p.id === s.paymentId)!.status).toBe('AUTHORIZED');
    expect(pays.find((p) => p.orderId === pending.paypal.orderId)!.status).toBe('EXPIRED');
    const capture = (await jobsOf(s.id)).find((j) => j.jobType === 'PAYMENT_CAPTURE')!;
    expect(capture.status).not.toBe('DONE');
    expect(capture.attempts).toBeGreaterThanOrEqual(1);
  });
});
