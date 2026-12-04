import { createHash } from 'node:crypto';
import { and, eq, lte, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { idempotencyKeys } from '../db/schema/index.js';
import { ConflictError } from './errors.js';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function hashRequestPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

export interface RunIdempotentOptions<T> {
  db: Db;
  key: string;
  scope: string;
  payload: unknown;
  now: Date;
  ttlMs?: number;
  run: () => Promise<{ status: number; body: T }>;
}

// 24h Idempotency-Key guard (reservation-api.md 1.5, data-model.md 3.5).
export async function runIdempotent<T>(opts: RunIdempotentOptions<T>): Promise<IdempotentResult<T>> {
  const { db, key, scope, payload, now, ttlMs = DEFAULT_TTL_MS, run } = opts;
  const requestHash = hashRequestPayload(payload);
  const expiresAt = new Date(now.getTime() + ttlMs);

  const inserted = await db
    .insert(idempotencyKeys)
    .values({
      key,
      scope,
      requestHash,
      status: 'IN_PROGRESS',
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });

  if (!inserted.length) {
    // Allow reclaiming an expired or previously failed key atomically.
    const reclaimed = await db
      .update(idempotencyKeys)
      .set({
        requestHash,
        status: 'IN_PROGRESS',
        responseStatus: null,
        responseBody: null,
        expiresAt,
      })
      .where(
        and(
          eq(idempotencyKeys.key, key),
          eq(idempotencyKeys.scope, scope),
          or(lte(idempotencyKeys.expiresAt, now), eq(idempotencyKeys.status, 'FAILED')),
        ),
      )
      .returning({ key: idempotencyKeys.key });

    if (!reclaimed.length) {
      const [existing] = await db
        .select()
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.scope, scope)))
        .limit(1);

      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new ConflictError(
            'IDEMPOTENCY_MISMATCH',
            'Idempotency-Key was already used with a different request payload.',
          );
        }
        if (existing.status === 'IN_PROGRESS') {
          throw new ConflictError(
            'IDEMPOTENCY_IN_PROGRESS',
            'A request with this Idempotency-Key is already being processed.',
          );
        }
        if (existing.status === 'COMPLETED' && existing.responseStatus !== null) {
          return {
            status: existing.responseStatus,
            body: existing.responseBody as T,
            replayed: true,
          };
        }
      }
      throw new ConflictError(
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is already being processed.',
      );
    }
  }

  try {
    const result = await run();
    await db
      .update(idempotencyKeys)
      .set({
        status: 'COMPLETED',
        responseStatus: result.status,
        responseBody: result.body as unknown,
      })
      .where(and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.scope, scope)));
    return { ...result, replayed: false };
  } catch (err) {
    await db
      .update(idempotencyKeys)
      .set({ status: 'FAILED' })
      .where(and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.scope, scope)))
      .catch(() => {});
    throw err;
  }
}
