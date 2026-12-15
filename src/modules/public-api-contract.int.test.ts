import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { reservations } from '../infra/db/schema/index.js';
import { bookingSession, startHarness, type Harness } from '../test-support/harness.js';
import { listPublicBranchesResponseSchema } from './branches/schemas.js';
import {
  cancelManageResponseSchema,
  getManageResponseSchema,
  lookupResponseSchema,
  patchManageResponseSchema,
  resendLinkResponseSchema,
} from './reservations/manage-schemas.js';
import { createPublicReservationResponseSchema } from './reservations/schemas.js';
import { availabilityResponseSchema, bookingSessionResponseSchema } from './slots/schemas.js';

// Table-driven / burst tests issue hundreds of requests; the 5s default flakes under full-suite load.
vi.setConfig({ testTimeout: 60_000 });

// Public API contract: every public endpoint's success body parses with its exported zod response schema
// *strictly* (no undeclared keys) and every error uses the reservation-api.md 1.3 envelope.
// Schemas: reservation-api.md 4.1–4.10.

const errorEnvelope = z
  .object({
    error: z
      .object({
        code: z.string().regex(/^[A-Z_]+$/),
        message: z.string().min(1),
        details: z.record(z.string(), z.unknown()).optional(),
        requestId: z.string().min(1),
      })
      .strict(),
  })
  .strict();

// Deep-strict copy of a zod object schema so leaked fields fail the contract.
function strictDeep(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(Object.entries(schema.shape).map(([k, v]) => [k, strictDeep(v as z.ZodType)]));
    return z.object(shape).strict();
  }
  if (schema instanceof z.ZodArray) return z.array(strictDeep(schema.element as z.ZodType));
  if (schema instanceof z.ZodNullable) return strictDeep(schema.unwrap() as z.ZodType).nullable();
  if (schema instanceof z.ZodOptional) return strictDeep(schema.unwrap() as z.ZodType).optional();
  return schema;
}

function expectContract(res: { statusCode: number; json: () => unknown }, status: number, schema: z.ZodType) {
  expect(res.statusCode).toBe(status);
  const parsed = strictDeep(schema).safeParse(res.json());
  expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues, null, 1)).toBe(true);
}

function expectError(res: { statusCode: number; json: () => unknown }, status: number, code: string) {
  expect(res.statusCode).toBe(status);
  const parsed = errorEnvelope.safeParse(res.json());
  expect(parsed.success, JSON.stringify(res.json())).toBe(true);
  expect((res.json() as { error: { code: string } }).error.code).toBe(code);
}

const PRIVATE_KEYS = ['internalNotes', 'privateNotes', 'internal_notes', 'private_notes', 'guestCountryCode', 'manageTokenVersion'];
function collectKeys(v: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => collectKeys(x, acc));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (acc.add(k), collectKeys(x, acc));
  return acc;
}

describe('Public API contract (PostgreSQL integration)', () => {
  let h: Harness;
  let session: string;
  let manageToken: string;
  let code: string;
  let version: number;

  beforeAll(async () => {
    h = await startHarness();
    session = await bookingSession(h);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  it('GET /public/branches (4.1)', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/public/branches' });
    expectContract(res, 200, listPublicBranchesResponseSchema);
    expect(res.json().data.length).toBeGreaterThan(0);
    expect(collectKeys(res.json()).has('telegramChatId')).toBe(false);
  });

  it('POST /public/booking-session (4.1.1)', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/api/v1/public/booking-session', payload: { turnstileToken: 'ok' } });
    expectContract(res, 200, bookingSessionResponseSchema);
    expectError(await h.app.inject({ method: 'POST', url: '/api/v1/public/booking-session', payload: {} }), 400, 'VALIDATION_ERROR');
  });

  it('GET /public/branches/:slug/availability (4.2)', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/v1/public/branches/myeongdong-central/availability?date=2026-12-26&pax=2',
      headers: { 'x-booking-session': session },
    });
    expectContract(res, 200, availabilityResponseSchema);
    expectError(
      await h.app.inject({ method: 'GET', url: '/api/v1/public/branches/myeongdong-central/availability?date=2026-12-26&pax=2' }),
      401,
      'BOOKING_SESSION_REQUIRED',
    );
    expectError(
      await h.app.inject({
        method: 'GET',
        url: '/api/v1/public/branches/no-such-branch/availability?date=2026-12-26&pax=2',
        headers: { 'x-booking-session': session },
      }),
      404,
      'NOT_FOUND',
    );
  });

  it('POST /public/reservations (4.3) + lookup (4.10)', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/public/reservations',
      headers: { 'x-booking-session': session, 'idempotency-key': randomUUID() },
      payload: {
        branchSlug: 'myeongdong-central',
        reservedDate: '2026-12-26',
        slotTime: '18:00',
        pax: 2,
        guestName: 'Contract Test',
        guestEmail: 'contract@example.com',
        guestPhone: '+14155550555',
        notes: 'contract',
        locale: 'en', // deployed booking still sends it; must be ignored, not 400
        policyAgreed: true,
        policyVersion: '2026-12-v1',
        turnstileToken: 'ok',
      },
    });
    expectContract(res, 201, createPublicReservationResponseSchema);
    code = res.json().data.reservationCode;
    expect(code).toMatch(/^WBJ-[A-Z0-9]{6}$/);

    const lookup = await h.app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/lookup',
      payload: { reservationCode: code, guestEmail: 'contract@example.com', turnstileToken: 'ok' },
    });
    expectContract(lookup, 200, lookupResponseSchema);
    manageToken = lookup.json().data.manageToken;

    expectError(
      await h.app.inject({
        method: 'POST',
        url: '/api/v1/public/manage/lookup',
        payload: { reservationCode: code, guestEmail: 'wrong@example.com', turnstileToken: 'ok' },
      }),
      404,
      'RESERVATION_LOOKUP_FAILED',
    );
  });

  it('GET /public/manage/:token (4.5) never exposes internal/private fields', async () => {
    await h.db
      .update(reservations)
      .set({ internalNotes: 'staff-only', privateNotes: 'secret' })
      .where(eq(reservations.reservationCode, code));
    const res = await h.app.inject({ method: 'GET', url: `/api/v1/public/manage/${manageToken}` });
    expectContract(res, 200, getManageResponseSchema);
    const keys = collectKeys(res.json());
    for (const k of PRIVATE_KEYS) expect(keys.has(k), k).toBe(false);
    expect(res.body).not.toContain('staff-only');
    expect(res.body).not.toContain('secret');
    version = res.json().data.version ?? res.json().data.reservation?.version;
    expect(typeof version).toBe('number');

    expectError(await h.app.inject({ method: 'GET', url: '/api/v1/public/manage/garbage.1.sig' }), 404, 'INVALID_MANAGE_TOKEN');
  });

  it('PATCH /public/manage/:token (4.6)', async () => {
    const res = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/public/manage/${manageToken}`,
      payload: { version, notes: 'updated' },
    });
    expectContract(res, 200, patchManageResponseSchema);
    expectError(
      await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${manageToken}`, payload: { version, notes: 'again' } }),
      409,
      'VERSION_CONFLICT',
    );
  });

  it('POST /public/manage/resend-link (4.9): 200 for an upcoming reservation, 404 RESERVATION_LOOKUP_FAILED otherwise', async () => {
    const known = await h.app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/resend-link',
      remoteAddress: '10.55.0.1',
      payload: { guestEmail: 'contract@example.com', turnstileToken: 'ok' },
    });
    const unknown = await h.app.inject({
      method: 'POST',
      url: '/api/v1/public/manage/resend-link',
      remoteAddress: '10.55.0.2',
      payload: { guestEmail: 'nobody-here@example.com', turnstileToken: 'ok' },
    });
    expectContract(known, 200, resendLinkResponseSchema);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('RESERVATION_LOOKUP_FAILED');
  });

  it('POST /public/manage/:token/cancel (4.8)', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/v1/public/manage/${manageToken}/cancel`,
      headers: { 'idempotency-key': randomUUID() },
      payload: {},
    });
    expectContract(res, 200, cancelManageResponseSchema);
    expectError(
      await h.app.inject({ method: 'POST', url: `/api/v1/public/manage/${manageToken}/cancel`, payload: {} }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('strictDeep self-check: rejects undeclared keys at any depth', () => {
    const s = strictDeep(z.object({ data: z.object({ a: z.array(z.object({ b: z.string() })).nullable() }) }));
    expect(s.safeParse({ data: { a: [{ b: 'x' }] } }).success).toBe(true);
    expect(s.safeParse({ data: { a: [{ b: 'x', leak: 1 }] } }).success).toBe(false);
    expect(s.safeParse({ data: { a: null }, extra: 1 }).success).toBe(false);
  });

  it('unknown routes use the error envelope', async () => {
    expectError(await h.app.inject({ method: 'GET', url: '/api/v1/public/nope' }), 404, 'NOT_FOUND');
  });
});
