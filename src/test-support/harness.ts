// Shared Testcontainers + app.inject harness for infra coverage tests (excluded from the build).
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq, lte, or } from 'drizzle-orm';
import { vi } from 'vitest';
import { FakeEmailAdapter } from '../adapters/email/brevo.adapter.js';
import { FakeBotProtectionAdapter } from '../adapters/fakes/bot-protection.fake.js';
import { FixedClockAdapter } from '../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../adapters/telegram/telegram.adapter.js';
import { buildApp, type App, type AppDeps } from '../app.js';
import { loadEnv } from '../config/env.js';
import { fixtureEnvSource } from '../config/fixture-env.js';
import { createDb, type Db } from '../infra/db/client.js';
import { runMigrations } from '../infra/db/migrate.js';
import { adminUsers, outboxJobs, userBranchPermissions, type AdminRole } from '../infra/db/schema/index.js';
import { AppEventBus } from '../infra/events/event-bus.js';
import { seedDatabase } from '../modules/branches/seed.js';
import { createAdminSession } from '../modules/auth/session.js';
import type { ClockPort } from '../ports/clock.port.js';

export const CONSOLE_ORIGIN = fixtureEnvSource.CONSOLE_ORIGIN!;
// Migration 0038 default tiers, and the same without 5-8 $50 (the pre-v1.13.0 9+ rule many tests are written against).
export const DEFAULT_DEPOSIT_TIERS = [
  { minPax: 5, maxPax: 8, amountUsd: 50 },
  { minPax: 9, maxPax: 19, amountUsd: 100 },
  { minPax: 20, maxPax: 29, amountUsd: 200 },
  { minPax: 30, maxPax: 39, amountUsd: 300 },
  { minPax: 40, maxPax: 49, amountUsd: 400 },
  { minPax: 50, maxPax: 59, amountUsd: 500 },
  { minPax: 60, maxPax: 69, amountUsd: 600 },
  { minPax: 70, maxPax: 79, amountUsd: 700 },
];
export const NINE_PLUS_DEPOSIT_TIERS = DEFAULT_DEPOSIT_TIERS.slice(1);
export const COOKIE_NAME = fixtureEnvSource.SESSION_COOKIE_NAME!;

export interface Harness {
  container: StartedPostgreSqlContainer;
  db: Db;
  app: App;
  clock: FixedClockAdapter;
  email: FakeEmailAdapter;
  telegram: FakeTelegramAdapter;
  payment: FakePaymentAdapter;
  botProtection: FakeBotProtectionAdapter;
  eventBus: AppEventBus;
  close: () => Promise<void>;
}

// 2026-12-24 09:00 KST by default; seeds the 9 canonical branches.
export async function startHarness(
  opts: { now?: string; seed?: boolean; env?: NodeJS.ProcessEnv; logger?: AppDeps['logger'] } = {},
): Promise<Harness> {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const database = createDb(container.getConnectionUri());
  const db = database.db;
  await runMigrations(db);
  if (opts.seed ?? true) await seedDatabase(db, null);

  const clock = new FixedClockAdapter(opts.now ?? '2026-12-24T00:00:00.000Z');
  const email = new FakeEmailAdapter();
  const telegram = new FakeTelegramAdapter();
  const payment = new FakePaymentAdapter();
  const botProtection = new FakeBotProtectionAdapter({ ok: true });
  const eventBus = new AppEventBus();
  const app = await buildApp({
    env: loadEnv({ ...fixtureEnvSource, ...opts.env, NODE_ENV: 'test', DATABASE_URL: container.getConnectionUri() }),
    db,
    checkDb: database.ping,
    eventBus,
    enableScheduler: false,
    adapters: { clock, botProtection, oauth: new FakeOAuthAdapter(), email, telegram, payment },
    logger: opts.logger ?? false,
  });

  return {
    container,
    db,
    app,
    clock,
    email,
    telegram,
    payment,
    botProtection,
    eventBus,
    close: async () => {
      await app.close();
      await database.close().catch(() => {});
      await container.stop();
    },
  };
}

export async function createAdmin(
  h: Pick<Harness, 'db'>,
  role: AdminRole,
  branchIds: string[] = [],
  email = `${role.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}@wangbijib.test`,
  isSuperAdmin = false,
): Promise<string> {
  const [u] = await h.db
    .insert(adminUsers)
    .values({ email, name: role, role, approvalStatus: 'APPROVED', isSuperAdmin })
    .returning({ id: adminUsers.id });
  if (branchIds.length) {
    await h.db.insert(userBranchPermissions).values(branchIds.map((branchId) => ({ userId: u!.id, branchId })));
  }
  return u!.id;
}

// Fresh session per call so state-changing calls (logout, role change) never poison later requests.
export async function sessionCookie(h: Pick<Harness, 'db' | 'clock'>, userId: string): Promise<string> {
  const { rawToken } = await createAdminSession(h.db, { userId, now: h.clock.now() });
  return `${COOKIE_NAME}=${rawToken}`;
}

export async function bookingSession(h: Pick<Harness, 'app'>, ip = '10.9.0.1'): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/api/v1/public/booking-session',
    remoteAddress: ip,
    payload: { turnstileToken: 'ok' },
  });
  if (res.statusCode !== 200) throw new Error(`booking-session failed: ${res.body}`);
  return res.json().data.bookingSessionToken as string;
}

// processOutboxBatch() returning 0 does not mean the outbox is idle: a fire-and-forget triggerOutboxImmediate batch
// may still hold claimed rows (RUNNING, locked) and send/void them later. Waits until no job is in flight or due.
export async function waitForOutboxIdle(db: Db, clock: ClockPort, reservationId?: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const busy = await db
        .select({ id: outboxJobs.id, jobType: outboxJobs.jobType, status: outboxJobs.status })
        .from(outboxJobs)
        .where(
          and(
            reservationId ? eq(outboxJobs.reservationId, reservationId) : undefined,
            or(
              eq(outboxJobs.status, 'RUNNING'),
              and(eq(outboxJobs.status, 'PENDING'), lte(outboxJobs.nextAttemptAt, clock.now())),
            ),
          ),
        );
      if (busy.length) throw new Error(`outbox not idle: ${JSON.stringify(busy)}`);
    },
    { timeout: 20_000, interval: 10 },
  );
}
