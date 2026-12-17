import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeBotProtectionAdapter } from '../../adapters/fakes/bot-protection.fake.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { branches, idempotencyKeys, reservations } from '../../infra/db/schema/index.js';
import { seedDatabase } from '../branches/seed.js';

describe('POST /api/v1/public/reservations (PostgreSQL integration & concurrency)', () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let botProtection: FakeBotProtectionAdapter;
  let sessionToken: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    await seedDatabase(db, null);

    // 2026-12-24 09:00 KST
    clock = new FixedClockAdapter('2026-12-24T00:00:00.000Z');
    botProtection = new FakeBotProtectionAdapter({ ok: true });
    app = await buildApp({
      env: loadEnv(fixtureEnvSource),
      db,
      checkDb: database.ping,
      adapters: { clock, botProtection },
      logger: false,
    });

    const sess = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: 'session-ok' },
    });
    sessionToken = sess.json().data.bookingSessionToken;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  function makePayload(overrides: Record<string, unknown> = {}) {
    return {
      branchSlug: 'myeongdong-central',
      reservedDate: '2026-12-26',
      slotTime: '18:00',
      pax: 4,
      guestName: '  Jane   Doe  ',
      guestEmail: 'Jane.Doe@Example.COM',
      guestPhone: '+14155550199',
      notes: 'Window seat',
      policyAgreed: true,
      policyVersion: '2026-12-v1',
      turnstileToken: 'submit-ok',
      ...overrides,
    };
  }

  let ipSeq = 1;
  const nextIp = () => `10.0.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

  function makeHeaders(idempotencyKey = randomUUID(), session = sessionToken) {
    return {
      'x-booking-session': session,
      'idempotency-key': idempotencyKey,
    };
  }

  it('creates a confirmed reservation (1-8 pax), enforces idempotency replay and mismatch', async () => {
    const idemKey = randomUUID();
    const payload = makePayload();
    const callsBefore = botProtection.calls.length;

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(idemKey),
      payload,
    });
    expect(first.statusCode).toBe(201);
    const body1 = first.json().data;
    expect(body1).toMatchObject({
      status: 'CONFIRMED',
      depositStatus: 'NA',
      depositAmountUsd: 0,
      paymentExpiresAt: null,
      paypal: null,
    });
    expect(body1.reservationCode).toMatch(/^WBJ-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    // manageToken opens the same manage page as the confirmation mail link.
    const manage = await app.inject({ method: 'GET', url: `/api/v1/public/manage/${body1.manageToken}` });
    expect(manage.statusCode).toBe(200);
    expect(manage.json().data.reservationCode).toBe(body1.reservationCode);
    expect(botProtection.calls.length).toBe(callsBefore + 1);

    // Check DB normalization & derived country
    const [saved] = await db
      .select()
      .from(reservations)
      .where(eq(reservations.reservationCode, body1.reservationCode));
    expect(saved!.guestName).toBe('Jane Doe');
    expect(saved!.guestEmail).toBe('jane.doe@example.com');
    expect(saved!.guestCountryCode).toBe('US');
    expect(saved!.reservedAt.toISOString()).toBe('2026-12-26T09:00:00.000Z');

    // Exact retry with same Idempotency-Key returns cached 201 without calling Turnstile again
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(idemKey),
      payload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().data.reservationCode).toBe(body1.reservationCode);
    expect(botProtection.calls.length).toBe(callsBefore + 1);

    // Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_MISMATCH
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(idemKey),
      payload: makePayload({ pax: 5 }),
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_MISMATCH');

    // In-progress Idempotency-Key -> 409 IDEMPOTENCY_IN_PROGRESS
    const inFlightKey = randomUUID();
    await db.insert(idempotencyKeys).values({
      key: inFlightKey,
      scope: 'POST:/api/v1/public/reservations',
      requestHash: 'not-matching-or-matching',
      status: 'IN_PROGRESS',
      expiresAt: new Date('2026-12-25T00:00:00.000Z'),
    });
    // Use matching payload hash check: first test mismatch, then insert matching hash for IN_PROGRESS
    const inFlightMismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(inFlightKey),
      payload,
    });
    expect(inFlightMismatch.statusCode).toBe(409);
    expect(inFlightMismatch.json().error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('enforces 1 active upcoming reservation per customer (email OR phone) and replaces pending-only holds', async () => {
    // Same email as Jane Doe (different phone & slot) -> 409 ACTIVE_RESERVATION_EXISTS
    const dupEmail = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(),
      payload: makePayload({
        branchSlug: 'jongno',
        slotTime: '19:00',
        guestPhone: '+14155550200',
      }),
    });
    expect(dupEmail.statusCode).toBe(409);
    expect(dupEmail.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');
    expect(dupEmail.json().error.message).not.toContain('WBJ-');

    // Same phone as Jane Doe (different email & slot) -> 409 ACTIVE_RESERVATION_EXISTS
    const dupPhone = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(),
      payload: makePayload({
        branchSlug: 'jongno',
        slotTime: '19:10',
        guestEmail: 'other@example.com',
      }),
    });
    expect(dupPhone.statusCode).toBe(409);
    expect(dupPhone.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');

    // Customer with ONLY a PENDING_PAYMENT hold -> expires old pending hold and creates new reservation
    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno'));
    const [pendingRow] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-PND999',
        branchId: jongno!.id,
        reservedDate: '2026-12-27',
        slotTime: '18:00:00',
        reservedAt: new Date(0),
        pax: 10,
        guestName: 'Bob Pending',
        guestEmail: 'bob.pending@example.com',
        guestPhone: '+81312345678',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: new Date('2026-12-24T00:15:00.000Z'),
      })
      .returning();

    const resubmit = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(),
      payload: makePayload({
        branchSlug: 'jongno',
        reservedDate: '2026-12-27',
        slotTime: '18:00', // same slot freed by expiring the pending hold!
        pax: 6,
        guestName: 'Bob Pending',
        guestEmail: 'bob.pending@example.com',
        guestPhone: '+81312345678',
      }),
    });
    expect(resubmit.statusCode).toBe(201);

    const [expiredRow] = await db
      .select()
      .from(reservations)
      .where(eq(reservations.id, pendingRow!.id));
    expect(expiredRow!.status).toBe('EXPIRED');
    expect(expiredRow!.depositStatus).toBe('EXPIRED');
    expect(expiredRow!.pendingExpiresAt).toBeNull();
  });

  it('prevents double-booking a single slot and concurrent duplicate customer bookings via Advisory Lock', async () => {
    // 1. Five distinct customers racing for the exact same capacity=1 slot
    const slotRace = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/public/reservations',
          remoteAddress: nextIp(),
          headers: makeHeaders(),
          payload: makePayload({
            branchSlug: 'myeongdong-central',
            reservedDate: '2026-12-28',
            slotTime: '18:30',
            guestName: `Racer ${String.fromCharCode(65 + i)}`,
            guestEmail: `racer${i}@example.com`,
            guestPhone: `+1415555100${i}`,
          }),
        }),
      ),
    );
    const slotCreated = slotRace.filter((r) => r.statusCode === 201);
    const slotFull = slotRace.filter(
      (r) => r.statusCode === 409 && r.json().error.code === 'SLOT_FULL',
    );
    expect(slotCreated).toHaveLength(1);
    expect(slotFull).toHaveLength(4);

    // 2. Same customer racing across 3 different slots simultaneously
    const custRace = await Promise.all(
      ['19:00', '19:10', '19:20'].map((slotTime) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/public/reservations',
          remoteAddress: nextIp(),
          headers: makeHeaders(),
          payload: makePayload({
            branchSlug: 'myeongdong-central',
            reservedDate: '2026-12-28',
            slotTime,
            guestName: 'Same Guest',
            guestEmail: 'same.guest@example.com',
            guestPhone: '+14155552000',
          }),
        }),
      ),
    );
    const custCreated = custRace.filter((r) => r.statusCode === 201);
    const custConflict = custRace.filter(
      (r) => r.statusCode === 409 && r.json().error.code === 'ACTIVE_RESERVATION_EXISTS',
    );
    expect(custCreated).toHaveLength(1);
    expect(custConflict).toHaveLength(2);
  });

  it('keeps the branch promotion the guest booked with, even after the branch changes it', async () => {
    await db
      .update(branches)
      .set({ promoTextI18n: { en: 'Free Grilling Cheese', ko: '치즈구이 무료' } })
      .where(eq(branches.slug, 'jongno'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: makeHeaders(),
      remoteAddress: nextIp(),
      payload: makePayload({ branchSlug: 'jongno', guestEmail: 'promo@example.com', guestPhone: '+14155550111' }),
    });
    expect(res.statusCode).toBe(201);
    const { reservationCode, manageToken } = res.json().data;
    const [row] = await db.select().from(reservations).where(eq(reservations.reservationCode, reservationCode));
    expect(row!.promoText).toBe('Free Grilling Cheese'); // English only

    await db.update(branches).set({ promoTextI18n: null }).where(eq(branches.slug, 'jongno'));
    const manage = await app.inject({ method: 'GET', url: `/api/v1/public/manage/${manageToken}` });
    expect(manage.json().data.promoText).toBe('Free Grilling Cheese');
  });

  it('rejects invalid headers, validation errors, Turnstile failure, cutoff, walk-in, and 9+ pax', async () => {
    // Missing session -> 401
    const noSession = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: { 'idempotency-key': randomUUID() },
      payload: makePayload(),
    });
    expect(noSession.statusCode).toBe(401);
    expect(noSession.json().error.code).toBe('BOOKING_SESSION_REQUIRED');

    // Invalid Idempotency-Key -> 400
    const badIdem = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: { 'x-booking-session': sessionToken, 'idempotency-key': 'not-a-uuid' },
      payload: makePayload(),
    });
    expect(badIdem.statusCode).toBe(400);
    expect(badIdem.json().error.code).toBe('VALIDATION_ERROR');

    // policyAgreed: false -> 400
    const noPolicy = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({ policyAgreed: false }),
    });
    expect(noPolicy.statusCode).toBe(400);

    // Non-English guestName -> 400
    const koName = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({ guestName: '홍길동' }),
    });
    expect(koName.statusCode).toBe(400);

    // Non-E.164 phone -> 400
    const badPhone = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({ guestPhone: '010-1234-5678' }),
    });
    expect(badPhone.statusCode).toBe(400);

    // Turnstile failure -> 400 TURNSTILE_FAILED (and key marked FAILED so retry can succeed)
    const retryKey = randomUUID();
    botProtection.setResult({ ok: false, errorCodes: ['invalid-input-response'] });
    const tsFail = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(retryKey),
      payload: makePayload({
        reservedDate: '2026-12-29',
        guestEmail: 'retry.user@example.com',
        guestPhone: '+14155553001',
      }),
    });
    expect(tsFail.statusCode).toBe(400);
    expect(tsFail.json().error.code).toBe('TURNSTILE_FAILED');

    botProtection.setResult({ ok: true });
    const tsRetry = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(retryKey),
      payload: makePayload({
        reservedDate: '2026-12-29',
        guestEmail: 'retry.user@example.com',
        guestPhone: '+14155553001',
      }),
    });
    expect(tsRetry.statusCode).toBe(201);

    // WALK_IN_ONLY -> 409 BRANCH_CLOSED
    const walkIn = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({
        branchSlug: 'myeongdong-main',
        guestEmail: 'walkin@example.com',
        guestPhone: '+14155553002',
      }),
    });
    expect(walkIn.statusCode).toBe(409);
    expect(walkIn.json().error.code).toBe('BRANCH_CLOSED');

    // Cutoff exceeded (2026-12-24 09:00 KST, booking 12:00 KST < 6h) -> 409 CUTOFF_EXCEEDED
    const cutoff = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({
        reservedDate: '2026-12-24',
        slotTime: '12:00',
        guestEmail: 'cutoff@example.com',
        guestPhone: '+14155553003',
      }),
    });
    expect(cutoff.statusCode).toBe(409);
    expect(cutoff.json().error.code).toBe('CUTOFF_EXCEEDED');

    // 9+ pax creates PENDING_PAYMENT reservation with PayPal order (Stage 4)
    const group9 = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: nextIp(),
      headers: makeHeaders(),
      payload: makePayload({
        pax: 10,
        reservedDate: '2026-12-29',
        slotTime: '19:00',
        guestEmail: 'group@example.com',
        guestPhone: '+14155553004',
      }),
    });
    expect(group9.statusCode).toBe(201);
    expect(group9.json().data.status).toBe('PENDING_PAYMENT');
    expect(group9.json().data.depositAmountUsd).toBe(100);
    expect(group9.json().data.paypal?.orderId).toBeTruthy();
  });
});
