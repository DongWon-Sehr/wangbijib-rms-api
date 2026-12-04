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
import { branches, publicHolidays, reservations, slotOverrides } from '../../infra/db/schema/index.js';
import { seedDatabase } from '../branches/seed.js';

describe('Public booking foundation APIs (PostgreSQL integration)', () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let botProtection: FakeBotProtectionAdapter;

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
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  it('GET /api/v1/public/branches returns ONLINE and WALK_IN_ONLY branches ordered with 7 operating hours', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/public/branches' });
    expect(res.statusCode).toBe(200);
    const list = res.json().data;
    expect(list.length).toBeGreaterThanOrEqual(8);
    expect(list.some((b: { bookingMode: string }) => b.bookingMode === 'HIDDEN')).toBe(false);
    expect(list.some((b: { slug: string; bookingMode: string }) => b.slug === 'myeongdong-main' && b.bookingMode === 'WALK_IN_ONLY')).toBe(true);
    for (const b of list) {
      expect(b.operatingHours).toHaveLength(7);
      expect(b.operatingHours.map((h: { dayOfWeek: number }) => h.dayOfWeek)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    }
  });

  it('POST /api/v1/public/booking-session verifies Turnstile and issues a session token', async () => {
    botProtection.setResult({ ok: false, errorCodes: ['invalid-input-response'] });
    const fail = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: 'bad-token' },
    });
    expect(fail.statusCode).toBe(400);
    expect(fail.json().error.code).toBe('TURNSTILE_FAILED');

    const blank = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: '   ' },
    });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.code).toBe('VALIDATION_ERROR');

    botProtection.setResult({ ok: true });
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: 'good-token' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.bookingSessionToken).toContain('.');
    expect(ok.json().data.expiresAt).toBe('2026-12-24T00:30:00.000Z');
  });

  it('reservations trigger computes reserved_at in KST and enforces pending_expires_at constraint', async () => {
    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno'));
    expect(jongno).toBeDefined();

    const [inserted] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-TEST01',
        branchId: jongno!.id,
        reservedDate: '2026-12-25',
        slotTime: '18:00:00',
        reservedAt: new Date(0), // overwritten by trigger
        pax: 4,
        guestName: 'Jane Doe',
        guestEmail: 'jane@example.com',
        guestPhone: '+14155550199',
        status: 'CONFIRMED',
      })
      .returning();

    // 2026-12-25 18:00 KST === 2026-12-25 09:00 UTC
    expect(inserted!.reservedAt.toISOString()).toBe('2026-12-25T09:00:00.000Z');
    expect(inserted!.searchText).toContain('WBJ-TEST01');
    expect(inserted!.searchText).toContain('Jane Doe');

    // PENDING_PAYMENT without pending_expires_at must violate CHECK constraint
    await expect(
      db.insert(reservations).values({
        reservationCode: 'WBJ-BAD001',
        branchId: jongno!.id,
        reservedDate: '2026-12-25',
        slotTime: '19:00:00',
        reservedAt: new Date(0),
        pax: 10,
        guestName: 'John Smith',
        guestEmail: 'john@example.com',
        guestPhone: '+14155550100',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: null,
      }),
    ).rejects.toThrow();
  });

  it('GET /api/v1/public/branches/:slug/availability enforces session, overrides, holidays, and active holds', async () => {
    // Missing session -> 401
    const noSession = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=4',
    });
    expect(noSession.statusCode).toBe(401);
    expect(noSession.json().error.code).toBe('BOOKING_SESSION_REQUIRED');

    // Issue session token
    const blank = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: '   ' },
    });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.code).toBe('VALIDATION_ERROR');

    botProtection.setResult({ ok: true });
    const sess = await app.inject({
      method: 'POST',
      url: '/api/v1/public/booking-session',
      payload: { turnstileToken: 'ok' },
    });
    const token = sess.json().data.bookingSessionToken as string;
    const headers = { 'x-booking-session': token };

    // WALK_IN_ONLY branch -> 409 BRANCH_CLOSED
    const walkIn = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/myeongdong-main/availability?date=2026-12-25&pax=4',
      headers,
    });
    expect(walkIn.statusCode).toBe(409);
    expect(walkIn.json().error.code).toBe('BRANCH_CLOSED');

    // Unknown branch -> 404 NOT_FOUND
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/does-not-exist/availability?date=2026-12-25&pax=4',
      headers,
    });
    expect(missing.statusCode).toBe(404);

    // Invalid calendar date -> 400 VALIDATION_ERROR
    const badDate = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-02-30&pax=4',
      headers,
    });
    expect(badDate.statusCode).toBe(400);
    expect(badDate.json().error.code).toBe('VALIDATION_ERROR');

    // Seed holiday (2026-12-25), override (19:00 closed), unexpired pending hold (18:30), expired pending hold (18:40)
    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno'));
    await db.insert(publicHolidays).values({
      holidayDate: '2026-12-25',
      name: '기독탄신일',
      source: 'MANUAL',
      isActive: true,
    });
    await db.insert(slotOverrides).values({
      branchId: jongno!.id,
      overrideDate: '2026-12-25',
      slotTime: '19:00:00',
      capacity: 0,
      reason: 'Private event',
    });
    await db.insert(reservations).values([
      {
        reservationCode: 'WBJ-HOLD01',
        branchId: jongno!.id,
        reservedDate: '2026-12-25',
        slotTime: '18:30:00',
        reservedAt: new Date(0),
        pax: 10,
        guestName: 'Active Hold',
        guestEmail: 'hold@example.com',
        guestPhone: '+14155550111',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: new Date('2026-12-24T00:15:00.000Z'), // unexpired
      },
      {
        reservationCode: 'WBJ-EXP001',
        branchId: jongno!.id,
        reservedDate: '2026-12-25',
        slotTime: '18:40:00',
        reservedAt: new Date(0),
        pax: 10,
        guestName: 'Expired Hold',
        guestEmail: 'exp@example.com',
        guestPhone: '+14155550112',
        status: 'PENDING_PAYMENT',
        depositStatus: 'PENDING',
        depositAmount: '100.00',
        pendingExpiresAt: new Date('2026-12-23T23:55:00.000Z'), // already expired
      },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=10',
      headers,
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.isPublicHoliday).toBe(true);
    expect(data.holidayName).toBe('기독탄신일');
    expect(data.operatingHours.dayOfWeek).toBe(0); // jongno uses Sunday hours on public holidays
    expect(data.depositRequired).toBe(true);
    expect(data.depositAmountUsd).toBe(100);

    const byTime = new Map(data.slots.map((s: { slotTime: string }) => [s.slotTime, s]));
    expect(byTime.get('18:00')).toEqual({ slotTime: '18:00', remainingTeams: 0, status: 'FULL' }); // CONFIRMED above
    expect(byTime.get('18:30')).toEqual({ slotTime: '18:30', remainingTeams: 0, status: 'FULL' }); // active PENDING
    expect(byTime.get('18:40')).toEqual({ slotTime: '18:40', remainingTeams: 1, status: 'AVAILABLE' }); // expired PENDING ignored
    expect(byTime.get('19:00')).toEqual({ slotTime: '19:00', remainingTeams: 0, status: 'CLOSED' }); // override 0

    // HTTP-level MAX_PAX_EXCEEDED and DATE_OUT_OF_RANGE
    const overPax = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=79',
      headers,
    });
    expect(overPax.statusCode).toBe(400);
    expect(overPax.json().error.code).toBe('MAX_PAX_EXCEEDED');

    const pastDate = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-23&pax=4',
      headers,
    });
    expect(pastDate.statusCode).toBe(400);
    expect(pastDate.json().error.code).toBe('DATE_OUT_OF_RANGE');

    const tooFarDate = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2027-01-15&pax=4',
      headers,
    });
    expect(tooFarDate.statusCode).toBe(400);
    expect(tooFarDate.json().error.code).toBe('DATE_OUT_OF_RANGE');

    const zeroPax = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=0',
      headers,
    });
    expect(zeroPax.statusCode).toBe(400);
    expect(zeroPax.json().error.code).toBe('VALIDATION_ERROR');

    // HIDDEN branch must be excluded from /public/branches and return 404 on availability
    await db.insert(branches).values({
      slug: 'secret-hidden-branch',
      nameI18n: { en: 'Hidden Branch', ko: '숨김 지점' },
      bookingMode: 'HIDDEN',
    });
    const listAfterHidden = await app.inject({ method: 'GET', url: '/api/v1/public/branches' });
    expect(
      listAfterHidden.json().data.some((b: { slug: string }) => b.slug === 'secret-hidden-branch'),
    ).toBe(false);
    const hiddenAvail = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/secret-hidden-branch/availability?date=2026-12-25&pax=2',
      headers,
    });
    expect(hiddenAvail.statusCode).toBe(404);
    expect(hiddenAvail.json().error.code).toBe('NOT_FOUND');

    // Tampered and expired X-Booking-Session -> 401 BOOKING_SESSION_REQUIRED
    const tampered = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=2',
      headers: { 'x-booking-session': `${token}tampered` },
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json().error.code).toBe('BOOKING_SESSION_REQUIRED');

    clock.set('2026-12-24T00:30:00.000Z'); // exact expiry
    const expired = await app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/jongno/availability?date=2026-12-25&pax=2',
      headers,
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe('BOOKING_SESSION_REQUIRED');
  });
});
