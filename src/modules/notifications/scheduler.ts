import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../infra/db/client.js';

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

  constructor(
    private readonly db: Db,
    private readonly logger?: FastifyBaseLogger,
  ) {}

  register(job: ScheduledJob, runOnStart = false): void {
    const tick = () => {
      if (this.stopped) return;
      const p = this.runWithLeaderLock(job).finally(() => {
        this.inFlight.delete(p);
      });
      this.inFlight.add(p);
    };

    if (runOnStart) tick();
    const timer = setInterval(tick, job.intervalMs);
    timer.unref();
    this.timers.push(timer);
  }

  async runWithLeaderLock(job: ScheduledJob): Promise<boolean> {
    try {
      const lockRes = await this.db.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_lock(hashtextextended(${`job:${job.name}`}, 0)) AS acquired`,
      );
      if (!lockRes[0]?.acquired) return false;
      try {
        await job.run();
        return true;
      } finally {
        await this.db
          .execute(sql`SELECT pg_advisory_unlock(hashtextextended(${`job:${job.name}`}, 0))`)
          .catch(() => undefined);
      }
    } catch (err) {
      this.logger?.error({ job: job.name, err }, 'scheduled job error');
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
