import { DrizzleQueryError } from 'drizzle-orm';

// security-rbac-and-privacy-policy.md 5: a failed query's message and `params` carry guest data (name, email, phone),
// so only the Postgres cause (code + message, no detail) leaves the process: logs, alerts and outbox last_error.
function queryError(err: unknown): DrizzleQueryError | null {
  if (err instanceof DrizzleQueryError) return err;
  return err instanceof Error && err.cause instanceof DrizzleQueryError ? err.cause : null;
}

function causeText(cause: unknown): string {
  const c = cause as { code?: string; message?: string } | undefined;
  return c ? [c.code, c.message].filter(Boolean).join(': ') : '';
}

// A refused DB connection throws an AggregateError with an empty message: show its code / first inner error instead,
// so a batch-failure alert never has a blank reason.
function emptyMessageText(err: Error): string {
  const e = err as Error & { code?: unknown; errors?: unknown };
  const inner = Array.isArray(e.errors) && e.errors[0] instanceof Error ? e.errors[0].message : '';
  return [typeof e.code === 'string' ? e.code : '', inner].filter(Boolean).join(': ') || e.name;
}

export function safeErrorText(err: unknown): string {
  const q = queryError(err);
  if (q) {
    const cause = causeText(q.cause);
    return `Database query failed${cause ? ` (${cause})` : ''}`;
  }
  let msg = err instanceof Error ? err.message || emptyMessageText(err) : String(err);
  // Node's fetch says only "fetch failed"; the reason (ETIMEDOUT, ENOTFOUND, ECONNRESET...) is in the cause.
  const cause = err instanceof Error && err.cause ? causeText(err.cause) : '';
  if (cause) msg += ` (${cause})`;
  return msg;
}

// For pino's `err` field: the default serializer would copy the query `params` as well.
export function safeErrorLog(err: unknown): { type: string; message: string; stack?: string } {
  const type = err instanceof Error ? err.name : typeof err;
  if (queryError(err) || !(err instanceof Error)) return { type, message: safeErrorText(err) };
  return { type, message: safeErrorText(err), ...(err.stack ? { stack: err.stack } : {}) };
}
