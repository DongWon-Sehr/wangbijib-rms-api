import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { providerErrorText } from '../../modules/notifications/outbox.js';
import { safeErrorLog, safeErrorText } from './safe-error.js';

describe('safeErrorText / safeErrorLog (security-rbac-and-privacy-policy.md 5)', () => {
  const pgCause = Object.assign(new Error('duplicate key value violates unique constraint "uq_x"'), {
    code: '23505',
    detail: 'Key (guest_email)=(guest@example.com) already exists.',
  });
  const queryErr = new DrizzleQueryError(
    'insert into "reservations" ("guest_name", "guest_email", "guest_phone") values ($1, $2, $3)',
    ['Jane Guest', 'guest@example.com', '+14155550100'],
    pgCause,
  );
  const pii = ['Jane Guest', 'guest@example.com', '+14155550100', 'insert into'];

  it('an empty-message error (refused DB connection) still gives a reason', () => {
    const refused = Object.assign(
      new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:5432'), new Error('connect ECONNREFUSED ::1:5432')], ''),
      { code: 'ECONNREFUSED' },
    );
    expect(safeErrorText(refused)).toBe('ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5432');
    expect(safeErrorText(new TypeError(''))).toBe('TypeError');
  });

  it('a failed query keeps only the Postgres code and message', () => {
    const text = safeErrorText(queryErr);
    expect(text).toBe('Database query failed (23505: duplicate key value violates unique constraint "uq_x")');
    for (const s of pii) expect(text).not.toContain(s);
  });

  it('also when the query error is wrapped as a cause', () => {
    const wrapped = new Error('Failed query: insert ... params: Jane Guest,guest@example.com', { cause: queryErr });
    for (const s of pii) expect(safeErrorText(wrapped)).not.toContain(s);
  });

  it('log object, outbox text and alerts carry no params or SQL', () => {
    const logged = JSON.stringify(safeErrorLog(queryErr));
    for (const s of pii) expect(logged).not.toContain(s);
    expect(safeErrorLog(queryErr)).not.toHaveProperty('stack');
    for (const s of pii) expect(providerErrorText(queryErr)).not.toContain(s);
  });

  it('other errors keep their message, fetch cause and stack', () => {
    const fetchErr = new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ETIMEDOUT' }) });
    expect(safeErrorText(fetchErr)).toBe('fetch failed (ETIMEDOUT: connect)');
    expect(safeErrorLog(fetchErr)).toMatchObject({ type: 'TypeError', message: 'fetch failed (ETIMEDOUT: connect)' });
    expect(safeErrorLog(fetchErr).stack).toContain('fetch failed');
    expect(safeErrorText('plain')).toBe('plain');
  });
});
