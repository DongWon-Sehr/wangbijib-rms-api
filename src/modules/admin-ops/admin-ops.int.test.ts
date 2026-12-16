import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { adminUsers, branches, reservations, slotOverrides } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession } from '../auth/session.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';

describe('Stage 5 Admin Operations APIs (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let adminCookie: string;
  let adminId: string;
  let branchId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);

    const [b] = await db
      .insert(branches)
      .values({
        slug: 'jongno',
        nameI18n: { en: 'Jongno', ko: '왕비집 종로점' },
        address: 'Seoul',
      })
      .returning();
    branchId = b!.id;

    const clock = new FixedClockAdapter(new Date('2026-12-05T01:00:00Z'));
    const env = loadEnv({
      ...fixtureEnvSource,
      NODE_ENV: 'test',
      DATABASE_URL: uri,
      CONSOLE_ORIGIN,
      SESSION_COOKIE_NAME: COOKIE_NAME,
    });

    app = await buildApp({
      env,
      db,
      checkDb: async () => true,
      eventBus: new AppEventBus(),
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: new FakePaymentAdapter(),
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
    adminId = admin!.id;

    const { rawToken } = await createAdminSession(db, {
      userId: adminId,
      ip: '127.0.0.1',
      userAgent: 'vitest',
      now: clock.now(),
    });
    adminCookie = `${COOKIE_NAME}=${rawToken}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  it('manages branches, slots, holidays, templates (with XSS strip), telegram channels, users, logs & analytics', async () => {
    // 1. Branches list + patch
    const bList = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/branches',
      headers: { cookie: adminCookie },
    });
    expect(bList.statusCode).toBe(200);
    expect(bList.json().data).toHaveLength(1);

    // holidayUsesSundayHours was removed; an older console may still send it, so it must be stripped, not rejected.
    const bPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/branches/${branchId}`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { maxPax: 24, holidayUsesSundayHours: true, telegramChatId: '-100999' },
    });
    expect(bPatch.statusCode).toBe(200);

    // Branch PATCH is schema-validated: non-https links and out-of-range values are rejected (security review S-9)
    for (const payload of [
      { googleMapLink: 'javascript:alert(1)' },
      { googleMapEmbedUrl: 'http://maps.google.com/embed' },
      { maxPax: 500 },
      { nameI18n: 'not-an-object' },
    ]) {
      const bad = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/branches/${branchId}`,
        headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
        payload,
      });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
    }

    // 2. Slot defaults & overrides
    const putSlots = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/slots/defaults?branchId=${branchId}`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { slots: [{ slotTime: '18:00', capacity: 1 }, { slotTime: '18:30', capacity: 2 }] },
    });
    expect(putSlots.statusCode).toBe(200);

    const patchOv = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/slots/overrides',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { branchId, dates: ['2026-12-25'], slotTimes: ['18:00'], capacity: 0, reason: '대관' },
    });
    expect(patchOv.statusCode).toBe(200);

    // Saving defaults again keeps date overrides of kept slots (only a removed slot loses its overrides).
    const putAgain = (slots: Array<{ slotTime: string; capacity: number }>) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/admin/slots/defaults?branchId=${branchId}`,
        headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
        payload: { slots },
      });
    expect((await putAgain([{ slotTime: '18:00', capacity: 3 }, { slotTime: '19:00', capacity: 2 }])).statusCode).toBe(200);
    expect(await db.select().from(slotOverrides)).toHaveLength(1);
    expect((await putAgain([{ slotTime: '18:00', capacity: 3 }, { slotTime: '18:00', capacity: 1 }])).statusCode).toBe(400);
    expect((await putAgain([{ slotTime: '19:00', capacity: 2 }])).statusCode).toBe(200);
    expect(await db.select().from(slotOverrides)).toHaveLength(0);
    expect((await putAgain([{ slotTime: '18:00', capacity: 1 }, { slotTime: '18:30', capacity: 2 }])).statusCode).toBe(200);

    // 3. Manual holiday CRUD
    const hCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/holidays',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { holidayDate: '2026-12-25', name: '성탄절' },
    });
    expect(hCreate.statusCode).toBe(201);

    const hList = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/holidays?year=2026',
      headers: { cookie: adminCookie },
    });
    expect(hList.json().data).toHaveLength(1);

    // 4. Mail template CRUD + XSS strip
    const tplCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mail-templates',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: {
        name: 'Alternative Branch',
        subject: 'Alternative Branch Available',
        bodyHtml: '<p>Hello [[customer_name]]</p><script>alert(1)</script>',
        requiresAltBranch: true,
      },
    });
    expect(tplCreate.statusCode).toBe(201);
    expect(tplCreate.json().data.bodyHtml).not.toContain('<script>');

    const preview = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mail-templates/preview',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { subject: 'Hi [[customer_name]] <b>', bodyHtml: '<p>[[pax]] · [[alt_branch_name_en]]</p><script>x</script>' },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.subject).toBe('Hi Jane Doe <b>');
    expect(preview.json().data.html).toContain('<p>4 · ');
    expect(preview.json().data.html).not.toContain('<script>');
    expect(preview.json().data.html).not.toContain('[[');

    // 5. Telegram channels
    const tgPatch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/telegram-channels/HQ',
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { chatId: '-100555' },
    });
    expect(tgPatch.statusCode).toBe(200);

    // 6. Protect last active ADMIN from demotion (409 LAST_ADMIN_PROTECTED)
    const demoteSelf = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/users/${adminId}`,
      headers: { cookie: adminCookie, origin: CONSOLE_ORIGIN },
      payload: { role: 'MANAGER' },
    });
    expect(demoteSelf.statusCode).toBe(409);
    expect(demoteSelf.json().error.code).toBe('LAST_ADMIN_PROTECTED');

    // 7. Activity logs & analytics
    await db.insert(reservations).values({
      reservationCode: 'WBJ-ANA001',
      branchId,
      reservedDate: '2026-12-15',
      slotTime: '18:00:00',
      reservedAt: new Date('2026-12-15T09:00:00Z'),
      pax: 4,
      guestName: 'Stats Guest',
      guestEmail: 'stats@example.com',
      guestPhone: '+14155550888',
      guestCountryCode: 'US',
      status: 'CONFIRMED',
      depositStatus: 'NA',
      depositAmount: '0',
    });

    const analytics = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-31',
      headers: { cookie: adminCookie },
    });
    expect(analytics.statusCode).toBe(200);
    expect(analytics.json().data.summary.totalReservations).toBe(1);
    expect(analytics.json().data.summary.totalPax).toBe(4);

    const logs = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/activity-logs',
      headers: { cookie: adminCookie },
    });
    expect(logs.statusCode).toBe(200);
    expect(logs.json().data.length).toBeGreaterThan(0);
  });
});
