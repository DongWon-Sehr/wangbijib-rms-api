import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq, isNull } from 'drizzle-orm';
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
import { seedMailTemplates } from '../../infra/db/seed-mail-templates.js';
import { activityLogs, adminUsers, branches, mailTemplates, outboxJobs, reservations } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession } from '../auth/session.js';
import type { NotificationRuntimeConfig } from './service.js';
import { sendVisitRemindersJob } from './visit-reminder.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';

describe('System mail templates + day-before reminder (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let branchId: string;
  const cookies: Record<'ADMIN' | 'MANAGER', string> = { ADMIN: '', MANAGER: '' };
  // 2026-12-05 10:00 KST: the reminder window for visits on 2026-12-06 is open.
  const clock = new FixedClockAdapter('2026-12-05T01:00:00Z');

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    const [b] = await db
      .insert(branches)
      .values({ slug: 'jongno', nameI18n: { en: 'Jongno', ko: '왕비집 종로점' }, address: 'Seoul' })
      .returning();
    branchId = b!.id;
    app = await buildApp({
      env: loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, CONSOLE_ORIGIN, SESSION_COOKIE_NAME: COOKIE_NAME }),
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
    for (const role of ['ADMIN', 'MANAGER'] as const) {
      const [u] = await db
        .insert(adminUsers)
        .values({ email: `${role.toLowerCase()}@wangbijib.com`, name: role, role, approvalStatus: 'APPROVED' })
        .returning();
      const { rawToken } = await createAdminSession(db, { userId: u!.id, ip: '127.0.0.1', userAgent: 'vitest', now: clock.now() });
      cookies[role] = `${COOKIE_NAME}=${rawToken}`;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  const list = async () =>
    (await app.inject({ method: 'GET', url: '/api/v1/admin/system-mail-templates', headers: { cookie: cookies.MANAGER } })).json()
      .data as Array<{ code: string; id: string; subject: string; bodyHtml: string; variables: string[] }>;

  it('migrate seeds the 13 automatic mails; the seed script adds the staff template once, never resurrecting it', async () => {
    const items = await list();
    expect(items.map((t) => t.code)).toContain('VISIT_REMINDER');
    expect(items).toHaveLength(13);
    expect(items.find((t) => t.code === 'BOOKING_CANCELLED')!.variables).toContain('cancel_reason');
    expect(items.find((t) => t.code === 'BOOKING_CANCELLED')!.variables).not.toContain('deposit_notice');
    const staff = () => db.select().from(mailTemplates).where(isNull(mailTemplates.systemCode));
    expect(await staff()).toEqual([]);

    expect(await seedMailTemplates(db, { includeStaff: true })).toBe(1);
    expect(await seedMailTemplates(db, { includeStaff: true })).toBe(0);
    const [custom] = await staff();
    expect(custom).toMatchObject({ name: '지점 변경 문의', requiresAltBranch: true });

    // Automatic rows are hidden from and protected against the staff template endpoints.
    const staffList = await app.inject({ method: 'GET', url: '/api/v1/admin/mail-templates', headers: { cookie: cookies.MANAGER } });
    expect(staffList.json().data.map((t: { name: string }) => t.name)).toEqual(['지점 변경 문의']);
    const delSystem = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/mail-templates/${items[0]!.id}`,
      headers: { cookie: cookies.MANAGER, origin: CONSOLE_ORIGIN },
    });
    expect(delSystem.statusCode).toBe(404);
    expect(await list()).toHaveLength(13);

    // A deleted staff template stays deleted across deploys (migrate seeds automatic mails only).
    await db.delete(mailTemplates).where(eq(mailTemplates.id, custom!.id));
    await runMigrations(db);
    expect(await staff()).toEqual([]);
  });

  it('saves an automatic mail (ADMIN only, sanitized) and previews with the system context', async () => {
    const put = (cookie: string, body: object) =>
      app.inject({
        method: 'PUT',
        url: '/api/v1/admin/system-mail-templates/VISIT_REMINDER',
        headers: { cookie, origin: CONSOLE_ORIGIN },
        payload: body,
      });
    const payload = { subject: 'Tomorrow: [[reservation_code]]', bodyHtml: '<p>Hi [[customer_name]]</p>[[reservation_details]]<script>x</script>' };
    expect((await put(cookies.MANAGER, payload)).statusCode).toBe(403);
    const saved = await put(cookies.ADMIN, payload);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data).toMatchObject({ code: 'VISIT_REMINDER', subject: 'Tomorrow: [[reservation_code]]' });
    expect(saved.json().data.bodyHtml).not.toContain('<script>');

    const unknown = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/system-mail-templates/NOPE',
      headers: { cookie: cookies.ADMIN, origin: CONSOLE_ORIGIN },
      payload,
    });
    expect(unknown.statusCode).toBe(400);

    const cancelled = (await list()).find((t) => t.code === 'BOOKING_CANCELLED')!;
    const preview = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mail-templates/preview',
      headers: { cookie: cookies.MANAGER, origin: CONSOLE_ORIGIN },
      payload: { subject: cancelled.subject, bodyHtml: cancelled.bodyHtml, systemCode: 'BOOKING_CANCELLED' },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.subject).toBe('[Wangbijib] Reservation Cancelled (WBJ-SAMPLE)');
    expect(preview.json().data.html).not.toContain('Cancellation fee');
    expect(preview.json().data.html).toContain('<strong>Reason:</strong> This reservation was cancelled automatically');
    expect(preview.json().data.html).not.toContain('[[');
  });

  it('sends the reminder once for tomorrow\'s confirmed visits, using the saved row, and again after a date change', async () => {
    const insert = (code: string, reservedDate: string, status: 'CONFIRMED' | 'CANCELLED', createdAt = new Date('2026-12-01T00:00:00Z')) =>
      db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId,
          reservedDate,
          slotTime: '18:30:00',
          reservedAt: new Date(`${reservedDate}T09:30:00Z`),
          pax: 4,
          guestName: 'Jane',
          guestEmail: `${code.toLowerCase()}@example.com`,
          guestPhone: '+14155550123',
          guestCountryCode: 'US',
          status,
          depositStatus: 'NA',
          depositAmount: '0',
          createdAt,
        })
        .returning()
        .then((r) => r[0]!);
    const due = await insert('WBJ-REM001', '2026-12-06', 'CONFIRMED');
    await insert('WBJ-REM002', '2026-12-07', 'CONFIRMED');
    await insert('WBJ-REM003', '2026-12-06', 'CANCELLED');

    const cfg: NotificationRuntimeConfig = {
      manageTokenSecret: 'x'.repeat(32),
      bookingOrigin: 'https://booking.example.com',
      consoleOrigin: CONSOLE_ORIGIN,
      outbox: { db, email: new FakeEmailAdapter(), telegram: new FakeTelegramAdapter(), eventBus: new AppEventBus(), clock },
    };
    const reminderJobs = async () =>
      (await db.select().from(outboxJobs)).filter((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'VISIT_REMINDER');

    clock.set('2026-12-05T00:59:00Z'); // 09:59 KST: window not open yet
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 0 });

    clock.set('2026-12-05T01:00:00Z');
    // Turned off in the console: nothing is sent or claimed; switched back on, the same guest is still reminded.
    const toggle = (isActive: boolean) =>
      app.inject({
        method: 'PUT',
        url: '/api/v1/admin/system-mail-templates/VISIT_REMINDER',
        headers: { cookie: cookies.ADMIN, origin: CONSOLE_ORIGIN },
        payload: { subject: 'Tomorrow: [[reservation_code]]', bodyHtml: '<p>Hi [[customer_name]]</p>', isActive },
      });
    expect((await toggle(false)).json().data.isActive).toBe(false);
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 0 });
    expect(await reminderJobs()).toHaveLength(0);
    expect((await toggle(true)).json().data.isActive).toBe(true);
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 1 });
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 0 });
    const jobs = await reminderJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.reservationId).toBe(due.id);
    expect((jobs[0]!.payloadJson as { subject: string }).subject).toBe('Tomorrow: WBJ-REM001');

    // Moved to 12-07: reminded again on 12-06 (with WBJ-REM002).
    await db.update(reservations).set({ reservedDate: '2026-12-07' }).where(eq(reservations.id, due.id));
    clock.set('2026-12-06T03:00:00Z');
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 2 });

    // Booked on D-2 → reminded; booked on D-1 (before or after 10:00 KST) or moved to tomorrow on D-1 → not.
    const d2 = await insert('WBJ-REM004', '2026-12-09', 'CONFIRMED', new Date('2026-12-07T05:00:00Z')); // 12-07 14:00 KST
    await insert('WBJ-REM005', '2026-12-09', 'CONFIRMED', new Date('2026-12-07T15:00:00Z')); // 12-08 00:00 KST
    await insert('WBJ-REM006', '2026-12-09', 'CONFIRMED', new Date('2026-12-08T02:00:00Z')); // 12-08 11:00 KST
    const moved = await insert('WBJ-REM007', '2026-12-09', 'CONFIRMED');
    const moveLog = (at: string) =>
      db.insert(activityLogs).values({
        actorType: 'GUEST',
        action: 'RESERVATION_UPDATE',
        targetType: 'RESERVATION',
        targetId: moved.id,
        changesJson: { reservedDate: { before: '2026-12-12', after: '2026-12-09' } },
        createdAt: new Date(at),
      });
    await moveLog('2026-12-07T14:59:00Z'); // moved on D-2 (23:59 KST): does not block
    await moveLog('2026-12-08T00:30:00Z'); // moved on D-1 09:30 KST
    // A same-day edit that does not touch the date does not block.
    await db.insert(activityLogs).values({
      actorType: 'ADMIN',
      action: 'RESERVATION_UPDATE',
      targetType: 'RESERVATION',
      targetId: d2.id,
      changesJson: { pax: { before: 4, after: 5 } },
      createdAt: new Date('2026-12-08T00:30:00Z'),
    });
    const before = (await reminderJobs()).length;
    clock.set('2026-12-08T04:00:00Z'); // 12-08 13:00 KST
    expect(await sendVisitRemindersJob(db, cfg)).toEqual({ sent: 1 });
    const fresh = (await reminderJobs()).slice(before);
    expect(fresh.map((j) => j.reservationId)).toEqual([d2.id]);
  });
});
