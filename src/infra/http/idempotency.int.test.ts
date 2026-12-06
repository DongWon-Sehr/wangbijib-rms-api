import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startHarness, type Harness } from '../../test-support/harness.js';
import { idempotencyKeys } from '../db/schema/index.js';
import { ConflictError } from './errors.js';
import { hashRequestPayload, runIdempotent } from './idempotency.js';

// Table-driven / burst tests issue hundreds of requests; the 5s default flakes under full-suite load.
vi.setConfig({ testTimeout: 60_000 });

const HOUR = 3_600_000;

// reservation-api.md 1.5 (`Idempotency-Key` 공통 규약) + data-model.md 3.5 `idempotency_keys`.
describe('runIdempotent (reservation-api.md 1.5)', () => {
  let h: Harness;
  let seq = 0;
  const key = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const scope = 'POST:/api/v1/test';

  beforeAll(async () => {
    h = await startHarness({ seed: false });
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const call = (k: string, payload: unknown, run: () => Promise<{ status: number; body: unknown }>, now = h.clock.now(), s = scope) =>
    runIdempotent({ db: h.db, key: k, scope: s, payload, now, run });

  async function conflictCode(p: Promise<unknown>): Promise<string> {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictError);
    return (err as ConflictError).code;
  }

  async function row(k: string, s = scope) {
    const [r] = await h.db
      .select()
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.key, k), eq(idempotencyKeys.scope, s)));
    return r;
  }

  it('same key + same payload replays the stored first response without re-running the handler', async () => {
    const k = key();
    const run = vi.fn(async () => ({ status: 201, body: { data: { id: 'r1' } } }));
    const first = await call(k, { a: 1, b: [1, 2] }, run);
    expect(first).toEqual({ status: 201, body: { data: { id: 'r1' } }, replayed: false });

    const second = await call(k, { b: [1, 2], a: 1, ignored: undefined }, run);
    expect(second).toEqual({ status: 201, body: { data: { id: 'r1' } }, replayed: true });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await row(k)).toMatchObject({ status: 'COMPLETED', responseStatus: 201 });
  });

  it('stores a 24h TTL (data-model.md 3.5 expires_at)', async () => {
    const k = key();
    const now = h.clock.now();
    await call(k, {}, async () => ({ status: 200, body: {} }), now);
    expect((await row(k))!.expiresAt.getTime() - now.getTime()).toBe(24 * HOUR);
  });

  it('same key + different payload → 409 IDEMPOTENCY_MISMATCH (also while in flight)', async () => {
    const k = key();
    await call(k, { pax: 4 }, async () => ({ status: 201, body: {} }));
    expect(await conflictCode(call(k, { pax: 5 }, async () => ({ status: 201, body: {} })))).toBe('IDEMPOTENCY_MISMATCH');

    const k2 = key();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inflight = call(k2, { pax: 4 }, async () => {
      await gate;
      return { status: 201, body: {} };
    });
    await vi.waitFor(async () => expect(await row(k2)).toBeTruthy());
    expect(await conflictCode(call(k2, { pax: 6 }, async () => ({ status: 201, body: {} })))).toBe('IDEMPOTENCY_MISMATCH');
    release();
    await inflight;
  });

  it('same key + same payload while the first request is in flight → 409 IDEMPOTENCY_IN_PROGRESS', async () => {
    const k = key();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run2 = vi.fn(async () => ({ status: 201, body: {} }));
    const inflight = call(k, { x: 1 }, async () => {
      await gate;
      return { status: 201, body: { ok: true } };
    });
    await vi.waitFor(async () => expect((await row(k))?.status).toBe('IN_PROGRESS'));
    expect(await conflictCode(call(k, { x: 1 }, run2))).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(run2).not.toHaveBeenCalled();
    release();
    expect((await inflight).body).toEqual({ ok: true });
  });

  it('parallel duplicate requests run the handler exactly once', async () => {
    const k = key();
    const run = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { status: 201, body: { n: 1 } };
    });
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => call(k, { same: true }, run)));
    expect(run).toHaveBeenCalledTimes(1);
    // Losers either see IN_PROGRESS or (if the winner already finished) the replayed response.
    for (const r of results) {
      if (r.status === 'fulfilled') expect(r.value.body).toEqual({ n: 1 });
      else expect((r.reason as ConflictError).code).toBe('IDEMPOTENCY_IN_PROGRESS');
    }
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
  });

  // Doc gap: reservation-api.md 1.5 does not define failed-request semantics. Current behaviour: a failed
  // attempt marks the key FAILED (no stored response) and the next request with that key re-runs the handler.
  it('a failed request marks the key FAILED and a retry with the same key re-executes', async () => {
    const k = key();
    await expect(call(k, { y: 1 }, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await row(k)).toMatchObject({ status: 'FAILED', responseStatus: null, responseBody: null });

    const retry = await call(k, { y: 1 }, async () => ({ status: 200, body: { second: true } }));
    expect(retry).toEqual({ status: 200, body: { second: true }, replayed: false });
    expect(await row(k)).toMatchObject({ status: 'COMPLETED', requestHash: hashRequestPayload({ y: 1 }) });
  });

  it('an expired key (>24h) is reclaimed even with a different payload', async () => {
    const k = key();
    const t0 = h.clock.now();
    await call(k, { v: 1 }, async () => ({ status: 201, body: { v: 1 } }), t0);
    const later = new Date(t0.getTime() + 24 * HOUR + 1000);
    const res = await call(k, { v: 2 }, async () => ({ status: 201, body: { v: 2 } }), later);
    expect(res).toEqual({ status: 201, body: { v: 2 }, replayed: false });
  });

  it('keys are scoped per endpoint (PRIMARY KEY (key, scope))', async () => {
    const k = key();
    await call(k, { a: 1 }, async () => ({ status: 201, body: 'A' }), h.clock.now(), 'POST:/a');
    const b = await call(k, { other: 1 }, async () => ({ status: 200, body: 'B' }), h.clock.now(), 'POST:/b');
    expect(b).toEqual({ status: 200, body: 'B', replayed: false });
  });

  it('payload hashing is canonical (key order / undefined-insensitive, array-order sensitive)', () => {
    expect(hashRequestPayload({ a: 1, b: { c: 2, d: 3 } })).toBe(hashRequestPayload({ b: { d: 3, c: 2 }, a: 1 }));
    expect(hashRequestPayload({ a: 1, z: undefined })).toBe(hashRequestPayload({ a: 1 }));
    expect(hashRequestPayload([1, 2])).not.toBe(hashRequestPayload([2, 1]));
    expect(hashRequestPayload({ a: null })).not.toBe(hashRequestPayload({}));
  });
});
