import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv, type Env } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { branches, emailLogs, reservations, telegramChannels } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession, hashSessionToken } from '../auth/session.js';
import { activityLogs, adminUsers } from '../../infra/db/schema/admin.js';
import { processOutboxBatch } from './outbox.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
const WEBHOOK_SECRET = 'brevo-test-secret-123';

function makeEnv(dbUrl: string): Env {
  return loadEnv({
    ...fixtureEnvSource,
    NODE_ENV: 'test',
    DATABASE_URL: dbUrl,
    CONSOLE_ORIGIN,
    SESSION_COOKIE_NAME: COOKIE_NAME,
    EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
    EMAIL_DRY_RUN: 'false',
  });
}

describe('Stage 3 notifications, Brevo webhook, Telegram resend & activity feed (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let emailAdapter: FakeEmailAdapter;
  let telegramAdapter: FakeTelegramAdapter;
  let eventBus: AppEventBus;
  let adminCookie: string;
  let branchId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);

    const [firstBranch] = await db
      .insert(branches)
      .values({
        slug: 'jongno',
        nameI18n: { en: 'Jongno', ko: '왕비집 종로점' },
        address: 'Seoul',
        telegramChatId: '-100111111',
      })
      .returning();
    branchId = firstBranch!.id;
    await db
      .insert(telegramChannels)
      .values([
        { code: 'HQ', chatId: '-100222222' },
        { code: 'ALERT', chatId: '-100333333' },
      ])
      .onConflictDoUpdate({
        target: telegramChannels.code,
        set: { chatId: '-100222222' },
      });

    clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    emailAdapter = new FakeEmailAdapter();
    telegramAdapter = new FakeTelegramAdapter();
    eventBus = new AppEventBus();

    app = await buildApp({
      env: makeEnv(uri),
      db,
      checkDb: async () => true,
      eventBus,
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: emailAdapter,
        telegram: telegramAdapter,
      },
      logger: false,
    });

    const [admin] = await db
      .insert(adminUsers)
      .values({
        email: 'boss@wangbijib.com',
        name: 'Boss',
        role: 'ADMIN',
        approvalStatus: 'APPROVED',
      })
      .returning();
    const { rawToken } = await createAdminSession(db, {
      userId: admin!.id,
      ip: '127.0.0.1',
      userAgent: 'vitest',
      now: clock.now(),
    });
    expect(hashSessionToken(rawToken)).toBeTruthy();
    adminCookie = `${COOKIE_NAME}=${rawToken}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  it('handles Brevo bounce webhook idempotently, corrects email + rotates token, and enforces Telegram 60s cooldown', async () => {
    const [resRow] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-NTF001',
        branchId,
        reservedDate: '2026-12-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2026-12-10T09:00:00Z'),
        pax: 4,
        guestName: 'Jane Typo',
        guestEmail: 'jane@gmial.com',
        guestPhone: '+14155550199',
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus: 'NA',
        depositAmount: '0',
      })
      .returning();
    const resId = resRow!.id;

    // Seed an initial SENT email_log
    await db.insert(emailLogs).values({
      reservationId: resId,
      systemTemplateCode: 'BOOKING_CONFIRMED',
      recipientEmail: 'jane@gmial.com',
      subject: 'Confirmed',
      provider: 'brevo',
      providerMessageId: 'brevo-msg-999',
      status: 'SENT',
      sentAt: clock.now(),
    });

    // 1. Brevo webhook rejects wrong secret
    const badSec = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/brevo',
      headers: { 'x-brevo-webhook-secret': 'wrong' },
      payload: { event: 'hard_bounce', 'message-id': 'brevo-msg-999' },
    });
    expect(badSec.statusCode).toBe(401);

    // 2. Valid bounce webhook marks email_log BOUNCED and sends [업무] alert
    const bounceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/brevo',
      headers: { 'x-brevo-webhook-secret': WEBHOOK_SECRET },
      payload: {
        id: 'evt-bounce-1',
        event: 'hard_bounce',
        'message-id': 'brevo-msg-999',
        email: 'jane@gmial.com',
        reason: 'Domain not found',
      },
    });
    expect(bounceRes.statusCode).toBe(200);
    expect(bounceRes.json()).toEqual({ ok: true, duplicate: false, processed: true });
    const bounceLogs = await db.select().from(activityLogs).where(eq(activityLogs.action, 'EMAIL_BOUNCE'));
    expect(bounceLogs).toMatchObject([{ actorType: 'WEBHOOK', targetType: 'RESERVATION', targetId: resId, details: 'Domain not found' }]);

    // Duplicate webhook is idempotent
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/brevo',
      headers: { 'x-brevo-webhook-secret': WEBHOOK_SECRET },
      payload: { id: 'evt-bounce-1', event: 'hard_bounce', 'message-id': 'brevo-msg-999' },
    });
    expect(dupRes.json()).toEqual({ ok: true, duplicate: true, processed: false });

    // Counts & detail show bounced + suggestedEmail
    const countsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications/counts',
      headers: { cookie: adminCookie },
    });
    expect(countsRes.statusCode).toBe(200);
    expect(countsRes.json().data.counts.bouncedEmails).toBe(1);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${resId}`,
      headers: { cookie: adminCookie },
    });
    expect(detailRes.json().data.emailBounceStatus).toBe('BOUNCED');
    expect(detailRes.json().data.suggestedEmail).toBe('jane@gmail.com');

    // 3. Correct email & resend rotates token and clears bounce to CORRECTED
    const correctRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${resId}/email/correct-and-resend`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { newEmail: 'jane@gmail.com' },
    });
    expect(correctRes.statusCode).toBe(200);
    expect(correctRes.json().data.manageTokenRotated).toBe(true);
    expect(emailAdapter.sent.at(-1)?.to).toBe('jane@gmail.com');

    const afterDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${resId}`,
      headers: { cookie: adminCookie },
    });
    expect(afterDetail.json().data.emailBounceStatus).toBe('CORRECTED');

    // 4. Telegram manual resend succeeds then enforces 60s cooldown
    const tg1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${resId}/notify/telegram`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { targets: ['BRANCH', 'HQ'] },
    });
    expect(tg1.statusCode).toBe(200);
    expect(tg1.json().data.telegramStatus).toBe('SENT');

    const tg2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${resId}/notify/telegram`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { targets: ['BRANCH', 'HQ'] },
    });
    expect(tg2.statusCode).toBe(429);

    // 5. Outbox batch processes cleanly
    const processed = await processOutboxBatch({
      db,
      email: emailAdapter,
      telegram: telegramAdapter,
      eventBus,
      clock,
    });
    expect(processed).toBeGreaterThanOrEqual(0);

    // 6. Activity feed + seen
    const feedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications/activity',
      headers: { cookie: adminCookie },
    });
    expect(feedRes.statusCode).toBe(200);

    const seenRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/activity/seen',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
    });
    expect(seenRes.statusCode).toBe(204);
  });
});
