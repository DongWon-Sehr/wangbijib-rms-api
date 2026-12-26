import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { PAYMENT_TTL_MS } from '../../config/constants.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  branchOperatingHours,
  bookingPolicy,
  branches,
  emailLogs,
  outboxJobs,
  reservationPayments,
  reservations,
  slotDefaults,
} from '../../infra/db/schema/index.js';
import { AppEventBus, type AppEventPayload } from '../../infra/events/event-bus.js';
import { issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { issuePendingToken, verifyPendingToken } from '../../infra/http/pending-token.js';
import { expirePendingPaymentsJob } from '../payments/jobs.js';
import { purgeAbandonedHoldsJob } from '../system/jobs.js';
import { NINE_PLUS_DEPOSIT_TIERS } from '../../test-support/harness.js';

const START = new Date('2026-12-05T01:00:00Z');

describe('Pending hold lifecycle: resume, release, purge (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let payment: FakePaymentAdapter;
  let eventBus: AppEventBus;
  let appSecret: string;
  let branchId: string;
  let ipSeq = 1;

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
      .values({ slug: 'myeongdong-central', nameI18n: { en: 'Myeongdong', ko: '명동' }, address: 'Seoul', maxPax: 40 })
      .returning();
    await db.update(bookingPolicy).set({ bookingCutoffHours: 1 });
    branchId = b!.id;
    for (let dow = 0; dow <= 6; dow++) {
      await db.insert(branchOperatingHours).values({ branchId, dayOfWeek: dow, isClosed: false, openTime: '11:30:00', closeTime: '22:00:00' });
    }
    // One team per slot: any self-counting would show up as SLOT_FULL.
    await db.insert(slotDefaults).values([
      { branchId, slotTime: '18:00:00', capacity: 1 },
      { branchId, slotTime: '19:00:00', capacity: 1 },
      { branchId, slotTime: '20:00:00', capacity: 1 },
    ]);

    clock = new FixedClockAdapter(START);
    payment = new FakePaymentAdapter();
    eventBus = new AppEventBus();
    const env = loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri });
    appSecret = env.APP_SECRET;
    app = await buildApp({
      env,
      db,
      checkDb: async () => true,
      eventBus,
      enableScheduler: false,
      adapters: { clock, botProtection: new BypassBotProtectionAdapter(), payment },
      logger: false,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  function create(overrides: Record<string, unknown> = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: `10.9.0.${ipSeq++}`,
      headers: {
        'x-booking-session': issueBookingSessionToken(appSecret, clock.now()).bookingSessionToken,
        'idempotency-key': randomUUID(),
      },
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
        turnstileToken: 'ok',
        ...overrides,
      },
    });
  }

  function release(code: string, pendingToken: string) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${code}/release`,
      remoteAddress: `10.9.1.${ipSeq++}`,
      payload: { pendingToken },
    });
  }

  const rowByCode = async (code: string) =>
    (await db.select().from(reservations).where(eq(reservations.reservationCode, code)))[0]!;

  it('pending token round-trips and rejects forgery', () => {
    const id = randomUUID();
    const t = issuePendingToken('secret-a', id);
    expect(verifyPendingToken('secret-a', t)).toBe(id);
    expect(verifyPendingToken('secret-b', t)).toBeNull();
    expect(verifyPendingToken('secret-a', `${t}x`)).toBeNull();
    expect(verifyPendingToken('secret-a', 'garbage')).toBeNull();
  });

  it('resume with unchanged details returns the same code, order and TTL; guest fields update in place', async () => {
    clock.set(START);
    const first = (await create({ slotTime: '18:00', guestEmail: 'a@example.com', guestPhone: '+14155550101' })).json().data;
    expect(first.pendingToken).toBeTruthy();

    clock.set(new Date(START.getTime() + 4 * 60_000));
    const res = await create({
      slotTime: '18:00',
      guestEmail: 'a@example.com',
      guestPhone: '+14155550101',
      guestName: 'Renamed Leader',
      notes: 'Birthday',
      resumePendingToken: first.pendingToken,
    });
    expect(res.statusCode).toBe(201);
    const again = res.json().data;
    expect(again.reservationCode).toBe(first.reservationCode);
    expect(again.paypal.orderId).toBe(first.paypal.orderId);
    expect(again.paymentExpiresAt).toBe(first.paymentExpiresAt);
    expect(again.paymentExpiresAt).toBe(new Date(START.getTime() + PAYMENT_TTL_MS).toISOString());

    const row = await rowByCode(first.reservationCode);
    expect(row).toMatchObject({ guestName: 'Renamed Leader', notes: 'Birthday', status: 'PENDING_PAYMENT' });
    expect(await db.select().from(reservations).where(eq(reservations.guestEmail, 'a@example.com'))).toHaveLength(1);
    expect(await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, row.id))).toHaveLength(1);
  });

  it('resume with changed slot/pax re-checks capacity without counting its own hold and replaces the order on amount change', async () => {
    clock.set(new Date(START.getTime() + 60 * 60_000));
    // 20:00 is taken by someone else.
    const other = (await create({ slotTime: '20:00', guestEmail: 'other@example.com', guestPhone: '+14155550102' })).json().data;
    expect(other.status).toBe('PENDING_PAYMENT');

    const first = (await create({ slotTime: '19:00', guestEmail: 'b@example.com', guestPhone: '+14155550103' })).json().data;
    const firstRow = await rowByCode(first.reservationCode);

    // Same slot, more pax (12 -> 25, $100 -> $200): own hold excluded, so capacity 1 still fits.
    clock.set(new Date(START.getTime() + 62 * 60_000));
    const bigger = await create({
      slotTime: '19:00',
      pax: 25,
      guestEmail: 'b@example.com',
      guestPhone: '+14155550103',
      resumePendingToken: first.pendingToken,
    });
    expect(bigger.statusCode).toBe(201);
    const b2 = bigger.json().data;
    expect(b2.reservationCode).toBe(first.reservationCode);
    expect(b2.depositAmountUsd).toBe(200);
    expect(b2.paypal.amount).toBe('200.00');
    expect(b2.paypal.orderId).not.toBe(first.paypal.orderId);
    expect(b2.paymentExpiresAt).toBe(first.paymentExpiresAt);

    const pays = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, firstRow.id));
    expect(pays.map((p) => [p.orderId, p.status]).sort()).toEqual(
      [
        [first.paypal.orderId, 'EXPIRED'],
        [b2.paypal.orderId, 'CREATED'],
      ].sort(),
    );

    // The replaced order cannot be authorized.
    const stale = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${first.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: first.paypal.orderId },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('PAYMENT_ORDER_SUPERSEDED');

    // Move to the taken 20:00 slot -> SLOT_FULL, the hold stays on 19:00.
    const full = await create({
      slotTime: '20:00',
      pax: 25,
      guestEmail: 'b@example.com',
      guestPhone: '+14155550103',
      resumePendingToken: first.pendingToken,
    });
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe('SLOT_FULL');
    expect((await rowByCode(first.reservationCode)).slotTime).toBe('19:00:00');

    // Move to free 18:00 on another date: same row moves and frees 19:00.
    const moved = await create({
      reservedDate: '2026-12-11',
      slotTime: '18:00',
      pax: 25,
      guestEmail: 'b@example.com',
      guestPhone: '+14155550103',
      resumePendingToken: first.pendingToken,
    });
    expect(moved.statusCode).toBe(201);
    expect(moved.json().data.reservationCode).toBe(first.reservationCode);
    expect(moved.json().data.paypal.orderId).toBe(b2.paypal.orderId); // amount unchanged -> same order
    const movedRow = await rowByCode(first.reservationCode);
    expect([movedRow.reservedDate, movedRow.slotTime, movedRow.reservedAt.toISOString()]).toEqual([
      '2026-12-11',
      '18:00:00',
      '2026-12-11T09:00:00.000Z',
    ]);
    const taker = await create({ slotTime: '19:00', guestEmail: 'c@example.com', guestPhone: '+14155550104' });
    expect(taker.statusCode).toBe(201);
  });

  it('invalid, expired or other-branch tokens fall back to creating a new row', async () => {
    clock.set(new Date(START.getTime() + 2 * 60 * 60_000));
    const forged = await create({
      reservedDate: '2026-12-12',
      guestEmail: 'd@example.com',
      guestPhone: '+14155550105',
      resumePendingToken: issuePendingToken('wrong-secret', randomUUID()),
    });
    expect(forged.statusCode).toBe(201);
    const first = forged.json().data;

    // After the TTL the token no longer resumes: a fresh row and a fresh TTL.
    const later = new Date(START.getTime() + 2 * 60 * 60_000 + PAYMENT_TTL_MS + 1000);
    clock.set(later);
    const res = await create({
      reservedDate: '2026-12-12',
      guestEmail: 'd@example.com',
      guestPhone: '+14155550105',
      resumePendingToken: first.pendingToken,
    });
    expect(res.statusCode).toBe(201);
    const second = res.json().data;
    expect(second.reservationCode).not.toBe(first.reservationCode);
    expect(second.paymentExpiresAt).toBe(new Date(later.getTime() + PAYMENT_TTL_MS).toISOString());

    // Dropping to 8 pax (no deposit) releases the hold and confirms a new row.
    const small = await create({
      reservedDate: '2026-12-12',
      pax: 8,
      guestEmail: 'd2@example.com',
      guestPhone: '+14155550115',
      slotTime: '19:00',
      resumePendingToken: second.pendingToken,
    });
    expect(small.statusCode).toBe(201);
    expect(small.json().data).toMatchObject({ status: 'CONFIRMED', pendingToken: null });
    expect((await rowByCode(second.reservationCode)).status).toBe('EXPIRED');
  });

  it('release frees the seat immediately, emits the SSE event, is idempotent, and 409s on CONFIRMED', async () => {
    clock.set(new Date(START.getTime() + 3 * 60 * 60_000));
    const held = (await create({ reservedDate: '2026-12-13', guestEmail: 'e@example.com', guestPhone: '+14155550106' })).json().data;
    const blocked = await create({ reservedDate: '2026-12-13', guestEmail: 'f@example.com', guestPhone: '+14155550107' });
    expect(blocked.json().error.code).toBe('SLOT_FULL');

    const events: AppEventPayload[] = [];
    const off = eventBus.subscribe((e) => events.push(e));
    expect((await release(held.reservationCode, 'nope')).statusCode).toBe(404);
    const r1 = await release(held.reservationCode, held.pendingToken);
    off();
    expect(r1.statusCode).toBe(204);
    expect(events).toEqual([expect.objectContaining({ type: 'RESERVATION_CHANGED', changeType: 'CANCELLED' })]);
    const row = await rowByCode(held.reservationCode);
    expect(row).toMatchObject({ status: 'EXPIRED', depositStatus: 'EXPIRED', pendingExpiresAt: null });
    const [pay] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, row.id));
    expect(pay!.status).toBe('EXPIRED');

    expect((await release(held.reservationCode, held.pendingToken)).statusCode).toBe(204);
    const now = await create({ reservedDate: '2026-12-13', guestEmail: 'f@example.com', guestPhone: '+14155550107' });
    expect(now.statusCode).toBe(201);

    // A confirmed reservation is never released.
    const toPay = now.json().data;
    const auth = await app.inject({
      method: 'POST',
      url: `/api/v1/public/reservations/${toPay.reservationCode}/payment/authorize`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: toPay.paypal.orderId },
    });
    expect(auth.statusCode).toBe(200);
    const r409 = await release(toPay.reservationCode, toPay.pendingToken);
    expect(r409.statusCode).toBe(409);
    expect(r409.json().error.code).toBe('RESERVATION_ALREADY_CONFIRMED');
    expect((await rowByCode(toPay.reservationCode)).status).toBe('CONFIRMED');

    // A confirmed guest cannot sneak a second booking through their old token either.
    const dup = await create({
      reservedDate: '2026-12-14',
      guestEmail: 'f@example.com',
      guestPhone: '+14155550107',
      resumePendingToken: toPay.pendingToken,
    });
    expect(dup.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');
  });

  // Release or TTL expiry lands after PayPal authorized but before the DB confirm.
  async function authorizeWithRace(during: (code: string, pendingToken: string) => Promise<void>, date: string, email: string) {
    const held = (await create({ reservedDate: date, slotTime: '18:00', guestEmail: email, guestPhone: `+1415555${String(ipSeq).padStart(4, '0')}` })).json().data;
    const original = payment.authorizeOrder.bind(payment);
    payment.authorizeOrder = async (input) => {
      const res = await original(input);
      await during(held.reservationCode, held.pendingToken);
      return res;
    };
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/public/reservations/${held.reservationCode}/payment/authorize`,
        remoteAddress: `10.9.2.${ipSeq++}`,
        headers: { 'idempotency-key': randomUUID() },
        payload: { orderId: held.paypal.orderId },
      });
      const row = await rowByCode(held.reservationCode);
      const [pay] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, row.id));
      const jobs = await db.select().from(outboxJobs).where(eq(outboxJobs.paymentId, pay!.id));
      return { res, row, pay: pay!, jobs };
    } finally {
      payment.authorizeOrder = original;
    }
  }

  it('release during the PayPal authorize call: no CONFIRMED row, new hold voided via outbox, 409', async () => {
    clock.set(new Date(START.getTime() + 4 * 60 * 60_000));
    const { res, row, pay, jobs } = await authorizeWithRace(
      async (code, token) => void expect((await release(code, token)).statusCode).toBe(204),
      '2026-12-15',
      'race1@example.com',
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
    expect(row.status).toBe('EXPIRED');
    expect(pay.authorizationId).toBeTruthy();
    expect(['VOID_PENDING', 'VOIDED']).toContain(pay.status);
    expect(jobs).toEqual([expect.objectContaining({ jobType: 'PAYMENT_VOID', requestKey: `void:${pay.id}` })]);
  });

  it('TTL expiry during the PayPal authorize call: no CONFIRMED row, new hold voided via outbox, 409', async () => {
    const t = new Date(START.getTime() + 5 * 60 * 60_000);
    clock.set(t);
    const { res, row, pay, jobs } = await authorizeWithRace(
      async () => {
        clock.set(new Date(t.getTime() + PAYMENT_TTL_MS + 1000));
        await expirePendingPaymentsJob(db, clock, eventBus);
      },
      '2026-12-16',
      'race2@example.com',
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_TTL_EXPIRED');
    expect(row.status).toBe('EXPIRED');
    expect(['VOID_PENDING', 'VOIDED']).toContain(pay.status);
    expect(jobs).toEqual([expect.objectContaining({ jobType: 'PAYMENT_VOID' })]);
  });

  it('TTL passing during the PayPal call before the expiry job runs still voids instead of confirming', async () => {
    const t = new Date(START.getTime() + 6 * 60 * 60_000);
    clock.set(t);
    const { res, row, jobs } = await authorizeWithRace(
      async () => clock.set(new Date(t.getTime() + PAYMENT_TTL_MS + 1000)),
      '2026-12-17',
      'race3@example.com',
    );
    expect(res.statusCode).toBe(409);
    expect(row.status).toBe('PENDING_PAYMENT'); // the 1-minute job converges it to EXPIRED; the seat is already free
    expect(jobs).toHaveLength(1);
  });

  it('purge deletes only old never-paid EXPIRED holds with their children', async () => {
    const t0 = new Date('2026-12-05T00:00:00Z');
    const base = {
      branchId,
      reservedDate: '2026-12-20',
      slotTime: '18:00:00',
      reservedAt: t0,
      pax: 12,
      guestName: 'Purge Test',
      guestPhone: '+14155550199',
      status: 'EXPIRED' as const,
      depositStatus: 'EXPIRED' as const,
      depositAmount: '100.00',
    };
    const old = new Date('2026-11-01T00:00:00Z');
    const recent = new Date('2026-11-20T00:00:00Z');
    const [abandoned, authorized, fresh, pendingOld] = await db
      .insert(reservations)
      .values([
        { ...base, reservationCode: 'PRG-OLD', guestEmail: 'p1@example.com', createdAt: old, updatedAt: old },
        { ...base, reservationCode: 'PRG-AUTH', guestEmail: 'p2@example.com', createdAt: old, updatedAt: old },
        { ...base, reservationCode: 'PRG-NEW', guestEmail: 'p3@example.com', createdAt: recent, updatedAt: recent },
        {
          ...base,
          reservationCode: 'PRG-PEND',
          guestEmail: 'p4@example.com',
          status: 'PENDING_PAYMENT' as const,
          depositStatus: 'PENDING' as const,
          pendingExpiresAt: old,
          createdAt: old,
          updatedAt: old,
        },
      ])
      .returning();
    await db.insert(reservationPayments).values([
      { reservationId: abandoned!.id, orderId: 'PRG-O1', authorizedAmount: '100.00', status: 'EXPIRED' },
      // Late approval voided after expiry: a real authorization existed -> keep.
      { reservationId: authorized!.id, orderId: 'PRG-O2', authorizationId: 'PRG-A2', authorizedAmount: '100.00', status: 'VOIDED' },
    ]);
    await db.insert(outboxJobs).values({ jobType: 'EMAIL_SEND', status: 'DONE', reservationId: abandoned!.id, payloadJson: {}, requestKey: 'prg-job' });
    await db.insert(emailLogs).values({ reservationId: abandoned!.id, recipientEmail: 'p1@example.com', subject: 's', status: 'SENT' });

    const lines: unknown[] = [];
    clock.set(new Date('2026-12-06T00:00:00Z'));
    const res = await purgeAbandonedHoldsJob(db, clock, { info: (o: unknown) => void lines.push(o) } as never);
    expect(res.purged).toBe(1);
    expect(lines).toEqual([expect.objectContaining({ job: 'purge-abandoned-holds', purged: 1 })]);
    expect(await db.select().from(activityLogs).where(eq(activityLogs.action, 'RESERVATION_PURGE'))).toMatchObject([
      { actorType: 'SYSTEM', targetType: 'RESERVATION', changesJson: { purged: 1 } },
    ]);

    const left = (await db.select({ code: reservations.reservationCode }).from(reservations)).map((r) => r.code);
    expect(left).not.toContain('PRG-OLD');
    expect(left).toEqual(expect.arrayContaining(['PRG-AUTH', 'PRG-NEW', 'PRG-PEND']));
    expect(await db.select().from(reservationPayments).where(eq(reservationPayments.orderId, 'PRG-O1'))).toHaveLength(0);
    expect(await db.select().from(outboxJobs).where(eq(outboxJobs.requestKey, 'prg-job'))).toHaveLength(0);
    expect(await db.select().from(emailLogs).where(eq(emailLogs.recipientEmail, 'p1@example.com'))).toHaveLength(0);
    void fresh;
    void pendingOld;
  });
});
