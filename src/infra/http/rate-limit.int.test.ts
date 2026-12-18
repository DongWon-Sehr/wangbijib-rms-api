import { randomUUID } from 'node:crypto';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { activityLogs, outboxJobs } from '../db/schema/index.js';
import {
  bookingSession,
  CONSOLE_ORIGIN,
  createAdmin,
  sessionCookie,
  startHarness,
  type Harness,
} from '../../test-support/harness.js';
import { DomainError } from './errors.js';
import { RATE_LIMITS, RateLimiter } from './rate-limit.js';

// Table-driven / burst tests issue hundreds of requests; the 5s default flakes under full-suite load.
vi.setConfig({ testTimeout: 60_000 });

const MIN = 60_000;
let ipSeq = 0;
const freshIp = () => `10.77.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;


// Sends `n` requests and returns the status codes. Each request may override remoteAddress via `build(i)`.
async function burst(h: Harness, n: number, build: (i: number) => InjectOptions) {
  const codes: number[] = [];
  let last: LightMyRequestResponse | undefined;
  for (let i = 0; i < n; i += 1) {
    last = await h.app.inject(build(i));
    codes.push(last.statusCode);
  }
  return { codes, last: last! };
}

function expect429(res: LightMyRequestResponse) {
  expect(res.statusCode).toBe(429);
  const body = res.json();
  expect(body.error.code).toBe('RATE_LIMITED');
  const retryAfter = Number(res.headers['retry-after']);
  expect(retryAfter).toBeGreaterThan(0);
  expect(body.error.details.retryAfterSeconds).toBe(retryAfter);
}

describe('RateLimiter (unit)', () => {
  it('fixed window: allows `limit` hits, then 429 with Retry-After rounded up, then resets', () => {
    const clock = new FixedClockAdapter('2026-12-24T00:00:00.000Z');
    const rl = new RateLimiter(clock);
    const rule = { scope: 't', limit: 3, windowMs: 10_000 };
    expect([1, 2, 3].map(() => rl.consume(rule, 'k').allowed)).toEqual([true, true, true]);
    expect(rl.consume(rule, 'k')).toEqual({ allowed: false, retryAfterSec: 10 });
    clock.set('2026-12-24T00:00:08.500Z');
    expect(rl.consume(rule, 'k')).toEqual({ allowed: false, retryAfterSec: 2 });
    expect(rl.consume(rule, 'other').allowed).toBe(true);
    expect(rl.consume({ ...rule, scope: 'u' }, 'k').allowed).toBe(true);
    clock.set('2026-12-24T00:00:10.000Z');
    expect(rl.consume(rule, 'k').allowed).toBe(true);
  });

  it('enforce throws DomainError 429 RATE_LIMITED and sets Retry-After', () => {
    const rl = new RateLimiter(new FixedClockAdapter('2026-12-24T00:00:00.000Z'));
    const headers: Record<string, string> = {};
    const reply = { header: (k: string, v: string) => (headers[k] = v) } as never;
    const rule = { scope: 'e', limit: 1, windowMs: 60_000 };
    rl.enforce(rule, 'k', reply);
    let err: unknown;
    try {
      rl.enforce(rule, 'k', reply);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).statusCode).toBe(429);
    expect((err as DomainError).code).toBe('RATE_LIMITED');
    expect(headers['Retry-After']).toBe('60');
  });

  it('RATE_LIMITS table matches reservation-api.md 11.2 for the documented public endpoints', () => {
    const perMin = (r: { limit: number; windowMs: number }) => [r.limit, r.windowMs / MIN];
    expect(perMin(RATE_LIMITS.publicBranchesIp)).toEqual([120, 1]);
    expect(perMin(RATE_LIMITS.bookingSessionIp)).toEqual([10, 10]);
    expect(perMin(RATE_LIMITS.availabilityIp)).toEqual([120, 1]);
    expect(perMin(RATE_LIMITS.availabilitySession)).toEqual([60, 1]);
    expect(perMin(RATE_LIMITS.createReservationIp)).toEqual([10, 10]);
    expect(perMin(RATE_LIMITS.manageTokenIp)).toEqual([30, 5]);
    expect(perMin(RATE_LIMITS.resendLinkIp)).toEqual([5, 15]);
    expect(perMin(RATE_LIMITS.resendLinkEmail)).toEqual([5, 15]);
    expect(perMin(RATE_LIMITS.resendLinkCooldown)).toEqual([1, 3]);
    expect(perMin(RATE_LIMITS.lookupIp)).toEqual([5, 15]);
    expect(perMin(RATE_LIMITS.lookupCode)).toEqual([5, 15]);
  });
});

describe('Route rate limits (reservation-api.md 11.2, PostgreSQL integration)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness();
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  it('GET/PATCH/POST /public/manage/:token* share 30 req / 5 min per IP, then reset after the window', async () => {
    const ip = freshIp();
    const token = 'not-a-real-token';
    const { codes, last } = await burst(h, 31, (i) =>
      i % 3 === 0
        ? { method: 'GET', url: `/api/v1/public/manage/${token}`, remoteAddress: ip }
        : i % 3 === 1
          ? { method: 'PATCH', url: `/api/v1/public/manage/${token}`, remoteAddress: ip, payload: { version: 1 } }
          : {
              method: 'POST',
              url: `/api/v1/public/manage/${token}/cancel`,
              remoteAddress: ip,
              headers: { 'idempotency-key': randomUUID() },
              payload: {},
            },
    );
    expect(codes.slice(0, 30).every((c) => c !== 429)).toBe(true);
    expect429(last);
    expect(Number(last.headers['retry-after'])).toBeLessThanOrEqual(300);

    // Another IP is unaffected.
    const other = await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${token}`, remoteAddress: freshIp() });
    expect(other.statusCode).not.toBe(429);

    const saved = h.clock.now();
    h.clock.set(new Date(saved.getTime() + 5 * MIN));
    const after = await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${token}`, remoteAddress: ip });
    expect(after.statusCode).not.toBe(429);
    h.clock.set(saved);
  });

  it('availability: 60 req / 1 min per booking-session token, even across IPs', async () => {
    const token = await bookingSession(h, freshIp());
    const { codes, last } = await burst(h, 61, () => ({
      method: 'GET',
      url: '/api/v1/public/branches/myeongdong-central/availability?date=2026-12-26&pax=2',
      remoteAddress: freshIp(),
      headers: { 'x-booking-session': token },
    }));
    expect(codes.slice(0, 60).every((c) => c === 200)).toBe(true);
    expect429(last);

    const otherSession = await bookingSession(h, freshIp());
    const ok = await h.app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/myeongdong-central/availability?date=2026-12-26&pax=2',
      remoteAddress: freshIp(),
      headers: { 'x-booking-session': otherSession },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('availability: 120 req / 1 min per IP regardless of session', async () => {
    const ip = freshIp();
    const sessions = [await bookingSession(h, freshIp()), await bookingSession(h, freshIp()), await bookingSession(h, freshIp())];
    const { codes, last } = await burst(h, 121, (i) => ({
      method: 'GET',
      url: '/api/v1/public/branches/myeongdong-central/availability?date=2026-12-26&pax=2',
      remoteAddress: ip,
      headers: { 'x-booking-session': sessions[i % 3]! },
    }));
    expect(codes.slice(0, 120).every((c) => c === 200)).toBe(true);
    expect429(last);
  });

  it('admin OAuth start is rate limited per IP with 429 + Retry-After', async () => {
    const ip = freshIp();
    const { last } = await burst(h, 40, () => ({
      method: 'GET',
      url: `/api/v1/admin/auth/oauth/google/start?redirectUri=${encodeURIComponent('http://localhost:5174/auth/callback/google')}`,
      remoteAddress: ip,
    }));
    expect429(last);
  });

  it('admin OAuth start allows 30 req / 5 min per IP, then 429 (reservation-api.md 11.2)', async () => {
    const ip = freshIp();
    const { codes, last } = await burst(h, 31, () => ({
      method: 'GET',
      url: `/api/v1/admin/auth/oauth/google/start?redirectUri=${encodeURIComponent('http://localhost:5174/auth/callback/google')}`,
      remoteAddress: ip,
    }));
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect429(last);
  });

  it('admin OAuth callback shares the admin-auth IP bucket', async () => {
    const ip = freshIp();
    const { last } = await burst(h, 40, () => ({
      method: 'POST',
      url: '/api/v1/admin/auth/google',
      remoteAddress: ip,
      payload: { code: 'x', redirectUri: 'http://localhost:5174/auth/callback/google', state: 'y' },
    }));
    expect429(last);
  });

  it('resend-link: 5 req / 15 min per email across IPs, and a 3-minute per-email send cooldown (neutral 200)', async () => {
    // Create a real upcoming reservation so a resend actually enqueues mail.
    const sess = await bookingSession(h, freshIp());
    const email = 'ratelimit-resend@example.com';
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      remoteAddress: freshIp(),
      headers: { 'x-booking-session': sess, 'idempotency-key': randomUUID() },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-27',
        slotTime: '18:00',
        pax: 2,
        guestName: 'Rate Limit',
        guestEmail: email,
        guestPhone: '+14155550777',
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'ok',
      },
    });
    expect(created.statusCode).toBe(201);

    const countResends = async () =>
      (await h.db.select().from(outboxJobs)).filter(
        (j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'MANAGE_LINK_RESEND',
      ).length;

    const resend = (ip: string) =>
      h.app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/resend-link',
        remoteAddress: ip,
        payload: { guestEmail: email.toUpperCase(), turnstileToken: 'ok' },
      });

    const r1 = await resend(freshIp());
    expect(r1.statusCode).toBe(200);
    const r2 = await resend(freshIp());
    expect(r2.statusCode).toBe(200);
    expect(r2.json().data.message).toBe(r1.json().data.message);
    expect(await countResends()).toBe(1); // second within 3-minute cooldown is silently dropped

    const saved = h.clock.now();
    h.clock.set(new Date(saved.getTime() + 3 * MIN));
    expect((await resend(freshIp())).statusCode).toBe(200);
    expect(await countResends()).toBe(2);
    // One audit entry per mail actually queued (cooldown repeats leave none).
    const audits = (await h.db.select().from(activityLogs)).filter((a) => a.action === 'MANAGE_LINK_RESEND');
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ actorType: 'GUEST', actorEmail: email, targetType: 'RESERVATION' });

    expect((await resend(freshIp())).statusCode).toBe(200);
    expect((await resend(freshIp())).statusCode).toBe(200);
    expect429(await resend(freshIp())); // 6th within 15 min for the same (normalized) email
    h.clock.set(saved);
  });

  it('lookup: 5 req / 15 min per reservation code across IPs', async () => {
    const { codes, last } = await burst(h, 6, () => ({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      remoteAddress: freshIp(),
      payload: { reservationCode: 'wbj-zzzzzz', guestEmail: 'nobody@example.com', turnstileToken: 'ok' },
    }));
    expect(codes.slice(0, 5).every((c) => c === 404)).toBe(true);
    expect429(last);
  });

  // reservation-api.md 11.2 `POST /public/reservations/:code/payment/authorize` = 15 req / 10 min (limiter runs after
  // body validation, so the payload must be schema-valid).
  it('PayPal authorize: 15 req / 10 min per IP (reservation-api.md 11.2)', async () => {
    const ip = freshIp();
    const { last } = await burst(h, 16, () => ({
      method: 'POST',
      url: '/api/v1/public/reservations/WBJ-ZZZZZZ/payment/authorize',
      remoteAddress: ip,
      headers: { 'idempotency-key': randomUUID() },
      payload: { orderId: 'ORDER-X' },
    }));
    expect429(last);
  });

  it('admin API: 300 req / 1 min per session (reservation-api.md 11.2)', async () => {
    const adminId = await createAdmin(h, 'ADMIN');
    const cookie = await sessionCookie(h, adminId);
    const req: InjectOptions = { method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie, origin: CONSOLE_ORIGIN } };
    // The limit is counted synchronously in onRequest, so the 300 allowed calls can run at once: 301 sequential
    // session lookups took over 30 s under full-suite load.
    const allowed = await Promise.all(Array.from({ length: 300 }, () => h.app.inject(req)));
    expect(allowed.map((r) => r.statusCode)).toEqual(Array(300).fill(200));
    expect429(await h.app.inject(req));
  });
});
