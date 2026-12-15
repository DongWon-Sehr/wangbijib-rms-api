import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../infra/db/client.js';
import { safeErrorLog } from '../../infra/logger/safe-error.js';

export interface ScheduledJob {
  name: string;
  intervalMs: number;
  run: () => Promise<void>;
}

// Single-instance advisory-locked scheduler (backend-architecture.md 6.1).
export class BatchScheduler {
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly logger?: FastifyBaseLogger,
    private readonly onJobError?: (jobName: string, err: unknown) => void | Promise<void>,
  ) {}

  register(job: ScheduledJob, runOnStart = false): void {
    const tick = () => {
      if (this.stopped) return;
      // One job at a time: each holds a pooled connection for its lock and needs another to work, so as many
      // jobs as the pool has connections starting together (all of them do at boot) would wait on each other forever.
      // A tick still queued at stop() is skipped; the one already running finishes before stop() resolves.
      const next = this.queue.then(() => (this.stopped ? false : this.runWithLeaderLock(job)));
      const p = (this.queue = next).finally(() => {
        this.inFlight.delete(p);
      });
      this.inFlight.add(p);
    };

    if (runOnStart) tick();
    const timer = setInterval(tick, job.intervalMs);
    timer.unref();
    this.timers.push(timer);
  }

  // Runs a job now, outside its interval (same lock); stop() waits for it like a tick.
  runNow(job: ScheduledJob): void {
    if (this.stopped) return;
    const p = this.runWithLeaderLock(job).finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  // Transaction-scoped lock: acquired and released on the same connection that the transaction
  // reserves, so it can never leak onto another pooled session (backend-architecture.md 6.1).
  async runWithLeaderLock(job: ScheduledJob): Promise<boolean> {
    try {
      return await this.db.transaction(async (tx) => {
        const lockRes = await tx.execute<{ acquired: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`job:${job.name}`}, 0)) AS acquired`,
        );
        if (!lockRes[0]?.acquired) return false;
        await job.run();
        return true;
      });
    } catch (err) {
      this.logger?.error({ job: job.name, err: safeErrorLog(err) }, 'scheduled job error');
      await Promise.resolve(this.onJobError?.(job.name, err)).catch(() => undefined);
      return false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
    await Promise.allSettled([...this.inFlight]);
  }
}
