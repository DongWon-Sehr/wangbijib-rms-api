import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeBotProtectionAdapter } from '../../adapters/fakes/bot-protection.fake.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { bookingPolicy, branches, outboxJobs, reservations } from '../../infra/db/schema/index.js';
import { seedDatabase } from '../branches/seed.js';
import { NINE_PLUS_DEPOSIT_TIERS } from '../../test-support/harness.js';

describe('Public manage APIs, CORS, and Rate Limiting (PostgreSQL integration)', () => {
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
    // These cases pin the 9+ tiers (8 = no deposit): no 5-8 tier.
    await db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });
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
      payload: { turnstileToken: 'ok' },
    });
    sessionToken = sess.json().data.bookingSessionToken;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  async function createReservation(overrides: Record<string, unknown> = {}, ip = '10.1.0.1') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: ip,
      headers: {
        'x-booking-session': sessionToken,
        'idempotency-key': randomUUID(),
      },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-26',
        slotTime: '18:00',
        pax: 4,
        guestName: 'Alice Kim',
        guestEmail: 'alice@example.com',
        guestPhone: '+14155550901',
        notes: 'Quiet table',
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'ok',
        ...overrides,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data.reservationCode as string;
  }

  it('enforces explicit Origin CORS allowlist and preflight headers', async () => {
    const allowed = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/public/branches',
      headers: { origin: fixtureEnvSource.BOOKING_ORIGIN! },
    });
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe(fixtureEnvSource.BOOKING_ORIGIN);
    expect(allowed.headers['access-control-allow-headers']).toContain('X-Booking-Session');
    expect(allowed.headers['access-control-allow-headers']).toContain('Idempotency-Key');
    expect(allowed.headers['access-control-allow-headers']).toContain('X-Manage-Token');

    const denied = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/public/branches',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(denied.statusCode).toBe(204);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('supports lookup (2-factor), GET manage detail with security headers, PATCH, email rotation, and cancel', async () => {
    const code = await createReservation({}, '10.1.0.10');

    // Lookup validation: both email & phone or neither -> 400
    const both = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: '10.2.0.1',
      payload: {
        reservationCode: code,
        guestEmail: 'alice@example.com',
        guestPhone: '+14155550901',
        turnstileToken: 'ok',
      },
    });
    expect(both.statusCode).toBe(400);

    // Mismatched email -> 404 RESERVATION_LOOKUP_FAILED
    const wrongEmail = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: '10.2.0.2',
      payload: {
        reservationCode: code,
        guestEmail: 'wrong@example.com',
        turnstileToken: 'ok',
      },
    });
    expect(wrongEmail.statusCode).toBe(404);
    expect(wrongEmail.json().error.code).toBe('RESERVATION_LOOKUP_FAILED');

    // Lookup by email -> 200 manageToken + manageUrl + security headers
    const byEmail = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: '10.2.0.3',
      payload: {
        reservationCode: code,
        guestEmail: 'ALICE@EXAMPLE.COM',
        turnstileToken: 'ok',
      },
    });
    expect(byEmail.statusCode).toBe(200);
    expect(byEmail.headers['referrer-policy']).toBe('no-referrer');
    expect(byEmail.headers['cache-control']).toBe('no-store');
    const token1 = byEmail.json().data.manageToken as string;
    expect(byEmail.json().data.manageUrl).toBe(`${fixtureEnvSource.BOOKING_ORIGIN}/r/${token1}`);

    // Lookup by phone returns the exact same token (version unchanged)
    const byPhone = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: '10.2.0.4',
      payload: {
        reservationCode: code,
        guestPhone: '+14155550901',
        turnstileToken: 'ok',
      },
    });
    expect(byPhone.statusCode).toBe(200);
    expect(byPhone.json().data.manageToken).toBe(token1);

    // GET /public/manage/:token
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.headers['referrer-policy']).toBe('no-referrer');
    expect(detail.headers['cache-control']).toBe('no-store');
    expect(detail.json().data).toMatchObject({
      reservationCode: code,
      version: 1,
      reservedDate: '2026-12-26',
      slotTime: '18:00',
      pax: 4,
      canModify: true,
      canCancel: true,
    });

    // Invalid token -> 404 INVALID_MANAGE_TOKEN
    const badTok = await app.inject({
      method: 'GET',
      url: `/api/v1/public/manage/${token1}tampered`,
      remoteAddress: '10.2.0.5',
    });
    expect(badTok.statusCode).toBe(404);
    expect(badTok.json().error.code).toBe('INVALID_MANAGE_TOKEN');

    // PATCH slot & pax
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
      payload: {
        version: 1,
        slotTime: '19:00',
        pax: 6,
        notes: 'Birthday',
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().data).toMatchObject({
      version: 2,
      slotTime: '19:00',
      pax: 6,
      notes: 'Birthday',
      requiresAdditionalDeposit: false,
      manageToken: null,
    });

    // Stale version -> 409 VERSION_CONFLICT
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
      payload: { version: 1, pax: 5 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');

    // Increase to 9+ pax -> replacement deposit order, reservation untouched (version stays 2)
    const over8 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
      payload: { version: 2, pax: 10 },
    });
    expect(over8.statusCode).toBe(200);
    expect(over8.json().data).toMatchObject({
      requiresAdditionalDeposit: true,
      reauthorizationReason: 'PAX_INCREASE',
      currentAuthorizedTotalUsd: 0,
      newDepositAmountUsd: 100,
      paypal: { currency: 'USD', amount: '100.00' },
    });

    // Self-edit email rotates manageTokenVersion and invalidates old token
    const emailEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
      payload: { version: 2, guestEmail: 'alice.new@example.com' },
    });
    expect(emailEdit.statusCode).toBe(200);
    const token2 = emailEdit.json().data.manageToken as string;
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    // Old token is now invalidated -> 404 INVALID_MANAGE_TOKEN
    const oldAccess = await app.inject({
      method: 'GET',
      url: `/api/v1/public/manage/${token1}`,
      remoteAddress: '10.2.0.5',
    });
    expect(oldAccess.statusCode).toBe(404);
    expect(oldAccess.json().error.code).toBe('INVALID_MANAGE_TOKEN');

    // Cancel with Idempotency-Key (and replay)
    const cancelKey = randomUUID();
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token2}/cancel`,
      remoteAddress: '10.2.0.5',
      headers: { 'idempotency-key': cancelKey },
      payload: { reason: 'Change of plans' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().data).toMatchObject({
      reservationCode: code,
      status: 'CANCELLED',
      depositStatus: 'NA',
      penaltyRate: 0,
      depositProcessing: 'COMPLETED',
    });

    const cancelReplay = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token2}/cancel`,
      remoteAddress: '10.2.0.5',
      headers: { 'idempotency-key': cancelKey },
      payload: { reason: 'Change of plans' },
    });
    expect(cancelReplay.statusCode).toBe(200);

    const cancelAgain = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${token2}/cancel`,
      remoteAddress: '10.2.0.5',
      headers: { 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(cancelAgain.statusCode).toBe(409);
    expect(cancelAgain.json().error.code).toBe('ALREADY_CANCELLED');
  });

  it('allows email-only edit within 30m modify cutoff, blocks other edits and enforces 1m cancel cutoff', async () => {
    const code = await createReservation(
      {
        reservedDate: '2026-12-27',
        slotTime: '18:00',
        guestEmail: 'cutoff.guest@example.com',
        guestPhone: '+14155550902',
      },
      '10.1.0.20',
    );
    const lookup = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: '10.2.0.20',
      payload: {
        reservationCode: code,
        guestEmail: 'cutoff.guest@example.com',
        turnstileToken: 'ok',
      },
    });
    const token = lookup.json().data.manageToken as string;

    // Changing to an email that already has an upcoming reservation would give that guest two.
    await createReservation(
      { reservedDate: '2026-12-28', slotTime: '18:00', guestEmail: 'taken.guest@example.com', guestPhone: '+14155550903' },
      '10.1.0.21',
    );
    const emailTaken = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token}`,
      remoteAddress: '10.2.0.20',
      payload: { version: 1, guestEmail: 'Taken.Guest@example.com' },
    });
    expect(emailTaken.statusCode).toBe(409);
    expect(emailTaken.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');

    // Advance clock to 2026-12-27 17:40 KST (20 min before 18:00 KST -> past 30m modify cutoff, before visit)
    clock.set('2026-12-27T08:40:00.000Z');
    const paxBlocked = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token}`,
      remoteAddress: '10.2.0.20',
      payload: { version: 1, pax: 3 },
    });
    expect(paxBlocked.statusCode).toBe(409);
    expect(paxBlocked.json().error.code).toBe('CUTOFF_EXCEEDED');

    // Email-only edit is still allowed before visit time
    const emailAllowed = await app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${token}`,
      remoteAddress: '10.2.0.20',
      payload: { version: 1, guestEmail: 'cutoff.fixed@example.com' },
    });
    expect(emailAllowed.statusCode).toBe(200);
    const rotatedToken = emailAllowed.json().data.manageToken as string;

    // Advance clock to 2026-12-27 17:59:30 KST (30s before visit -> past 1m cancel cutoff)
    clock.set('2026-12-27T08:59:30.000Z');
    const cancelBlocked = await app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${rotatedToken}/cancel`,
      remoteAddress: '10.2.0.20',
      headers: { 'idempotency-key': randomUUID() },
      payload: {},
    });
    expect(cancelBlocked.statusCode).toBe(409);
    expect(cancelBlocked.json().error.code).toBe('CUTOFF_EXCEEDED');
  });

  it('returns 404 on resend-link for unknown emails and enforces 5 req / 15m rate limit on resend-link and lookup', async () => {
    const ipResend = '10.3.0.1';
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/resend-link',
        remoteAddress: ipResend,
        payload: { guestEmail: `nobody${i}@example.com`, turnstileToken: 'ok' },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('RESERVATION_LOOKUP_FAILED');
    }
    const limited = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/resend-link',
      remoteAddress: ipResend,
      payload: { guestEmail: 'nobody5@example.com', turnstileToken: 'ok' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // Lookup rate limit: 5 req / 15m per IP
    const ipLookup = '10.3.0.2';
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/lookup',
        remoteAddress: ipLookup,
        payload: {
          reservationCode: `WBJ-NOPE0${i}`,
          guestEmail: 'nobody@example.com',
          turnstileToken: 'ok',
        },
      });
      expect(res.statusCode).toBe(404);
    }
    const lookupLimited = await app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: ipLookup,
      payload: {
        reservationCode: 'WBJ-NOPE99',
        guestEmail: 'nobody@example.com',
        turnstileToken: 'ok',
      },
    });
    expect(lookupLimited.statusCode).toBe(429);
    expect(lookupLimited.json().error.code).toBe('RATE_LIMITED');
  });
  it('guest lookup & resend: only CONFIRMED/CANCELLED before visit + 10 min; PENDING_PAYMENT has its own error', async () => {
    const saved = clock.now();
    const T = new Date('2027-01-10T03:00:00.000Z'); // 12:00 KST
    clock.set(T.toISOString());
    const [branch] = await db.select().from(branches).limit(1);
    const min = 60_000;
    let n = 0;
    const mk = async (status: 'CONFIRMED' | 'CANCELLED' | 'NO_SHOW' | 'EXPIRED' | 'PENDING_PAYMENT', offsetMin: number) => {
      n += 1;
      const reservedAt = new Date(T.getTime() + offsetMin * min);
      const code = `WBJ-GL${String(n).padStart(4, '0')}`;
      const email = `guest-lookup-${n}@example.com`;
      const [r] = await db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: branch!.id,
          reservedDate: new Date(reservedAt.getTime() + 9 * 60 * min).toISOString().slice(0, 10),
          slotTime: new Date(reservedAt.getTime() + 9 * 60 * min).toISOString().slice(11, 19),
          reservedAt,
          pax: 2,
          guestName: 'Lookup Probe',
          guestEmail: email,
          guestPhone: `+1415555${String(1000 + n)}`,
          status,
          ...(status === 'PENDING_PAYMENT' ? { pendingExpiresAt: new Date(T.getTime() + 5 * min) } : {}),
        })
        .returning();
      return { id: r!.id, code, email };
    };
    const lookup = (code: string, email: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/lookup',
        remoteAddress: `10.9.${n}.${Math.floor(Math.random() * 250)}`,
        payload: { reservationCode: code, guestEmail: email, turnstileToken: 'ok' },
      });
    const resend = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/resend-link',
        remoteAddress: `10.8.${n}.${Math.floor(Math.random() * 250)}`,
        payload: { guestEmail: email, turnstileToken: 'ok' },
      });
    const resendJobs = async (reservationId: string) =>
      (await db.select().from(outboxJobs)).filter(
        (j) =>
          j.reservationId === reservationId &&
          (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'MANAGE_LINK_RESEND',
      ).length;

    const wrong = await lookup('WBJ-NOPE77', 'nobody@example.com');
    expect(wrong.statusCode).toBe(404);
    const { requestId: _rid, ...notFoundBody } = wrong.json().error;

    const cases = [
      { status: 'CONFIRMED', offset: -9, lookup: 200, resend: 200 }, // visit + 10 min still ahead
      { status: 'CONFIRMED', offset: -10, lookup: 404, resend: 404 }, // exactly visit + 10 min = 방문완료
      { status: 'NO_SHOW', offset: -60, lookup: 404, resend: 404 },
      { status: 'CANCELLED', offset: 24 * 60, lookup: 200, resend: 404 },
      { status: 'CANCELLED', offset: -10, lookup: 404, resend: 404 },
      { status: 'EXPIRED', offset: 24 * 60, lookup: 404, resend: 404 },
      { status: 'PENDING_PAYMENT', offset: 24 * 60, lookup: 409, resend: 404 },
    ] as const;
    for (const c of cases) {
      const r = await mk(c.status, c.offset);
      const lk = await lookup(r.code, r.email);
      expect([c.status, c.offset, lk.statusCode]).toEqual([c.status, c.offset, c.lookup]);
      if (c.lookup === 200) expect(lk.json().data.manageToken).toBeTruthy();
      if (c.lookup === 404) expect(lk.json().error).toMatchObject(notFoundBody); // same as a wrong code: no existence hint
      if (c.lookup === 409) {
        expect(lk.json().error.code).toBe('RESERVATION_PAYMENT_INCOMPLETE');
        expect(lk.json().data).toBeUndefined();
      }
      const rs = await resend(r.email);
      expect([c.status, c.offset, rs.statusCode]).toEqual([c.status, c.offset, c.resend]);
      if (c.resend === 404) expect(rs.json().error.code).toBe('RESERVATION_LOOKUP_FAILED');
      expect(await resendJobs(r.id)).toBe(c.resend === 200 ? 1 : 0);
    }
    clock.set(saved.toISOString());
  });
});
