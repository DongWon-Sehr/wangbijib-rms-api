import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../../infra/db/client.js';
import { BatchScheduler } from './scheduler.js';

describe('BatchScheduler leader lock (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let a: ReturnType<typeof createDb>;
  let b: ReturnType<typeof createDb>;

  const advisoryLocks = async () => {
    const rows = await b.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`,
    );
    return rows[0]!.n;
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    a = createDb(container.getConnectionUri());
    b = createDb(container.getConnectionUri());
  }, 60_000);

  afterAll(async () => {
    await a?.close();
    await b?.close();
    await container?.stop();
  });

  it('does not leak the lock when the job keeps pool connections busy', async () => {
    const scheduler = new BatchScheduler(a.db);
    let background: Promise<unknown> = Promise.resolve();
    const ran = await scheduler.runWithLeaderLock({
      name: 'leak-check',
      intervalMs: 60_000,
      run: async () => {
        // A still-open transaction reserves the idle pooled connection (the one that took a session
        // lock), so a separate unlock statement would run on another session and leak the lock.
        background = a.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_sleep(0.3)`);
        });
        await new Promise((r) => setTimeout(r, 50));
      },
    });
    expect(ran).toBe(true);
    await background;
    expect(await advisoryLocks()).toBe(0);

    // Another instance (separate pool) can take the same job right after.
    const other = new BatchScheduler(b.db);
    expect(await other.runWithLeaderLock({ name: 'leak-check', intervalMs: 60_000, run: async () => {} })).toBe(true);
  });

  it('lets only one instance run a job at a time and reports failures', async () => {
    const errors: string[] = [];
    const s1 = new BatchScheduler(a.db);
    const s2 = new BatchScheduler(b.db, undefined, (job) => {
      errors.push(job);
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = s1.runWithLeaderLock({ name: 'exclusive', intervalMs: 60_000, run: () => gate });
    await new Promise((r) => setTimeout(r, 100));
    expect(await s2.runWithLeaderLock({ name: 'exclusive', intervalMs: 60_000, run: async () => {} })).toBe(false);
    release();
    expect(await first).toBe(true);

    expect(
      await s2.runWithLeaderLock({
        name: 'boom',
        intervalMs: 60_000,
        run: async () => {
          throw new Error('kaput');
        },
      }),
    ).toBe(false);
    expect(errors).toEqual(['boom']);
    expect(await advisoryLocks()).toBe(0);
  });

  it('stop() waits for the running job and skips the ones still queued (graceful shutdown)', async () => {
    const scheduler = new BatchScheduler(a.db);
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const job = (name: string, wait: boolean) => ({
      name,
      intervalMs: 60_000,
      run: async () => {
        if (wait) await gate;
        ran.push(name);
      },
    });
    scheduler.register(job('slow', true), true);
    scheduler.register(job('queued', false), true);
    scheduler.runNow(job('now', true));
    await new Promise((r) => setTimeout(r, 100));
    const stopped = scheduler.stop();
    release();
    await stopped;
    expect(ran.sort()).toEqual(['now', 'slow']);
    expect(await advisoryLocks()).toBe(0);
  });
});
