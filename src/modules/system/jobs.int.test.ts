import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { randomUUID } from 'node:crypto';
import { eq, gte } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  adminSessions,
  adminUsers,
  branches,
  emailLogs,
  idempotencyKeys,
  publicHolidays,
  reservationPayments,
  reservations,
  telegramChannels,
  telegramLogs,
} from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { syncPublicHolidaysFromApi, updateHoliday } from '../admin-ops/service.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { expirePendingPaymentsJob } from '../payments/jobs.js';
import {
  anonymizeOldPiiJob,
  AUTO_REJECT_REASON,
  cleanupExpiredSessionsJob,
  MASKED,
  MASKED_EMAIL,
  purgeRejectedUsersJob,
  syncPublicHolidaysJob,
} from './jobs.js';

const NOW = new Date('2026-12-05T01:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

describe('system batch jobs (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let branchId: string;
  const clock = new FixedClockAdapter(NOW);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    const [b] = await db.insert(branches).values({ slug: 'jongno', nameI18n: { en: 'J', ko: '종로' } }).returning();
    branchId = b!.id;
    await db.insert(telegramChannels).values({ code: 'ALERT', chatId: '-100alert' });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
    await container?.stop();
  });

  it('cleanup-expired-sessions deletes sessions 30+ days past expiry/revoke and expired idempotency keys', async () => {
    const [u] = await db.insert(adminUsers).values({ name: 'S', role: 'VIEWER', approvalStatus: 'APPROVED' }).returning();
    const base = { userId: u!.id, absoluteExpiresAt: new Date(NOW.getTime() + 86_400_000) };
    await db.insert(adminSessions).values([
      { ...base, tokenHash: 'live', expiresAt: new Date(NOW.getTime() + 86_400_000) },
      { ...base, tokenHash: 'expired-recent', expiresAt: daysAgo(10) },
      { ...base, tokenHash: 'expired-old', expiresAt: daysAgo(31) },
      { ...base, tokenHash: 'revoked-old', expiresAt: new Date(NOW.getTime() + 86_400_000), revokedAt: daysAgo(40) },
    ]);
    await db.insert(idempotencyKeys).values([
      { scope: 's', key: 'old', requestHash: 'h', status: 'COMPLETED', expiresAt: daysAgo(1) },
      { scope: 's', key: 'new', requestHash: 'h', status: 'COMPLETED', expiresAt: new Date(NOW.getTime() + 3_600_000) },
    ]);

    expect(await cleanupExpiredSessionsJob(db, clock)).toEqual({ deletedSessions: 2, deletedIdempotencyKeys: 1 });
    const left = (await db.select().from(adminSessions)).map((s) => s.tokenHash).sort();
    expect(left).toEqual(['expired-recent', 'live']);
    expect(await cleanupExpiredSessionsJob(db, clock)).toEqual({ deletedSessions: 0, deletedIdempotencyKeys: 0 });
  });

  it('purge-rejected-users: reminder once per account, 30-day auto reject, 90-day mask + delete', async () => {
    const telegram = new FakeTelegramAdapter();
    const [p8] = await db
      .insert(adminUsers)
      .values({ name: 'Pending8 <b>&', email: 'p8@x.com', createdAt: daysAgo(8) })
      .returning();
    await db.insert(adminUsers).values({ name: 'Pending2', email: 'p2@x.com', createdAt: daysAgo(2) });
    const [p31] = await db.insert(adminUsers).values({ name: 'Pending31', email: 'p31@x.com', createdAt: daysAgo(31) }).returning();
    const [old] = await db
      .insert(adminUsers)
      .values({ name: 'OldReject', email: 'old@x.com', approvalStatus: 'REJECTED', rejectedAt: daysAgo(91), createdAt: daysAgo(120) })
      .returning();
    await writeActivityLog(db, {
      actorType: 'ADMIN',
      actorId: old!.id,
      actorEmail: 'old@x.com',
      actorName: 'OldReject',
      action: 'AUTH_LOGIN',
      targetType: 'ADMIN_USER',
      targetId: old!.id,
      targetSummary: 'OldReject (old@x.com)',
    });

    const r1 = await purgeRejectedUsersJob(db, clock, telegram, 'https://console.example.com');
    expect(r1).toEqual({ reminded: 2, autoRejected: 1, deleted: 1 }); // p8 + p31 reminded, p31 then rejected
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0]!.parseMode).toBe('HTML');
    expect(telegram.sent[0]!.text).toContain('[어드민] 가입 신청 - 7일째 승인대기');
    expect(telegram.sent[0]!.text).toContain('Pending8 &lt;b&gt;&amp;');
    expect(telegram.sent[0]!.text).toContain('<a href="https://console.example.com/settings?tab=users&amp;status=PENDING">승인 페이지 열기</a>');
    expect(telegram.sent[0]!.text).not.toContain('Pending2');

    const [rejected] = await db.select().from(adminUsers).where(eq(adminUsers.id, p31!.id));
    expect(rejected).toMatchObject({ approvalStatus: 'REJECTED', rejectedReason: AUTO_REJECT_REASON });
    const rejectLog = (await db.select().from(activityLogs).where(eq(activityLogs.targetId, p31!.id)))[0]!;
    expect(rejectLog).toMatchObject({ actorType: 'SYSTEM', action: 'USER_REJECT' });

    expect(await db.select().from(adminUsers).where(eq(adminUsers.id, old!.id))).toHaveLength(0);
    const oldLogs = await db.select().from(activityLogs).where(eq(activityLogs.targetId, old!.id));
    const login = oldLogs.find((l) => l.action === 'AUTH_LOGIN')!;
    expect(login).toMatchObject({ actorId: old!.id, actorEmail: MASKED_EMAIL, actorName: MASKED, targetSummary: MASKED });
    expect(oldLogs.some((l) => l.action === 'PII_ANONYMIZE' && l.actorType === 'SYSTEM')).toBe(true);

    // Second run: nothing new crossed 7 days since the last reminder → no duplicate reminder.
    const r2 = await purgeRejectedUsersJob(db, clock, telegram);
    expect(r2).toEqual({ reminded: 0, autoRejected: 0, deleted: 0 });
    expect(telegram.sent).toHaveLength(1);
    expect(p8).toBeTruthy();
  });

  it('anonymize-old-pii masks reservations older than 3 years (KST) plus linked email/audit/payment PII', async () => {
    const mk = (code: string, reservedDate: string) =>
      db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId,
          reservedDate,
          slotTime: '18:00:00',
          reservedAt: new Date(`${reservedDate}T18:00:00+09:00`),
          pax: 2,
          guestName: `Name ${code}`,
          guestEmail: `${code}@example.com`,
          guestPhone: '+14155550000',
          notes: 'allergy',
          status: 'CONFIRMED',
        })
        .returning()
        .then((r) => r[0]!);
    const old = await mk('WBJ-OLD001', '2023-12-05');
    const edge = await mk('WBJ-EDGE01', '2023-12-06'); // exactly 3 * 365 days → kept
    await db.insert(emailLogs).values({ reservationId: old.id, recipientEmail: old.guestEmail, subject: `Hi Name WBJ-OLD001`, status: 'SENT' });
    await writeActivityLog(db, {
      actorType: 'GUEST',
      actorEmail: old.guestEmail,
      actorName: old.guestName,
      ip: '203.0.113.9',
      action: 'RESERVATION_UPDATE',
      targetType: 'RESERVATION',
      targetId: old.id,
      targetSummary: `WBJ-OLD001 / Name WBJ-OLD001`,
      changes: { guestPhone: { before: '+1', after: '+2' }, pax: { before: 2, after: 3 } },
    });
    await db.insert(reservationPayments).values({
      reservationId: old.id,
      authorizedAmount: '100',
      status: 'VOIDED',
      orderId: 'ORDER-1',
      rawPayload: { id: 'ORDER-1', payer: { email_address: 'x@y.com' }, amount: { value: '100' } },
    });

    expect(await anonymizeOldPiiJob(db, clock)).toEqual({ anonymized: 1 });
    const [o] = await db.select().from(reservations).where(eq(reservations.id, old.id));
    expect(o).toMatchObject({ guestName: MASKED, guestEmail: MASKED_EMAIL, guestPhone: '', notes: null, manageTokenVersion: 2, pax: 2 });
    expect(o!.anonymizedAt).toBeTruthy();
    const [e] = await db.select().from(reservations).where(eq(reservations.id, edge.id));
    expect(e!.anonymizedAt).toBeNull();
    const [el] = await db.select().from(emailLogs).where(eq(emailLogs.reservationId, old.id));
    expect(el).toMatchObject({ recipientEmail: MASKED_EMAIL, subject: `Hi ${MASKED}` });
    const [al] = await db.select().from(activityLogs).where(eq(activityLogs.targetId, old.id));
    expect(al!.targetSummary).toBe(`WBJ-OLD001 / ${MASKED}`);
    expect(al).toMatchObject({ actorEmail: MASKED_EMAIL, actorName: MASKED, ip: null });
    expect(al!.changesJson).toEqual({ guestPhone: '[MASKED]', pax: { before: 2, after: 3 } });
    const [pay] = await db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, old.id));
    expect(pay!.rawPayload).toEqual({ id: 'ORDER-1', payer: '[MASKED]', amount: { value: '100' } });
    expect(pay!.orderId).toBe('ORDER-1');

    expect(await anonymizeOldPiiJob(db, clock)).toEqual({ anonymized: 0 });
  });

  it('sync-public-holidays skips without a service key and before the 1st 05:00 KST', async () => {
    const bus = new AppEventBus();
    expect(await syncPublicHolidaysJob(db, undefined, clock, bus)).toHaveProperty('skipped');
    const early = new FixedClockAdapter(new Date('2026-11-30T19:00:00Z')); // 2026-12-01 04:00 KST
    expect(await syncPublicHolidaysJob(db, 'key', early, bus)).toEqual({ skipped: 'before 05:00 KST on the 1st' });
    await writeActivityLog(db, { actorType: 'SYSTEM', action: 'HOLIDAY_SYNC', targetType: 'HOLIDAY', targetId: '2026' });
    // NOW (2026-12-05) is after this month's 05:00 and a SYSTEM sync already exists → no API call.
    expect(await syncPublicHolidaysJob(db, 'key', clock, bus)).toEqual({ skipped: 'already synced this month' });
  });

  // reservation-and-slot-policy.md 4.1: API rows upserted, MANUAL untouched, source-removed API rows deactivated,
  // admin is_active overrides on API rows survive every re-sync.
  it('sync-public-holidays deactivates source-removed holidays and keeps admin overrides', async () => {
    const bus = new AppEventBus();
    const item = (locdate: number, dateName: string) => ({ locdate, dateName, isHoliday: 'Y' });
    const respond = (items: unknown) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              response: {
                header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' },
                body: { items: items === '' ? '' : { item: items }, totalCount: Array.isArray(items) ? items.length : items ? 1 : 0 },
              },
            }),
          ),
        ),
      );
    const rows = async () =>
      Object.fromEntries(
        (await db.select().from(publicHolidays).where(gte(publicHolidays.holidayDate, '2031-01-01'))).map((r) => [
          r.holidayDate,
          { source: r.source, isActive: r.isActive, adminOverride: r.adminOverride, name: r.name },
        ]),
      );
    const [u] = await db.insert(adminUsers).values({ name: 'H', role: 'ADMIN', approvalStatus: 'APPROVED' }).returning();
    const admin = { id: u!.id, sessionId: randomUUID(), email: null, name: 'H', role: 'ADMIN' } as AdminPrincipal;
    try {
      await db.insert(publicHolidays).values({ holidayDate: '2031-05-05', name: '수동', source: 'MANUAL' });
      respond([item(20310101, '신정'), item(20310301, '삼일절'), item(20310505, '어린이날'), item(20310606, '현충일')]);
      expect(await syncPublicHolidaysFromApi(db, 'key', 2031, clock, bus)).toEqual({ syncedCount: 3, deactivatedCount: 0 });

      // Admin turns off an API holiday that is still in the source, and turns back on one that will vanish.
      await updateHoliday(db, admin, '2031-03-01', { isActive: false }, clock, bus);

      // 신정 and 현충일 disappear (single-object item shape); 삼일절 stays off; MANUAL untouched.
      respond(item(20310301, '삼일절'));
      expect(await syncPublicHolidaysFromApi(db, 'key', 2031, clock, bus)).toEqual({ syncedCount: 1, deactivatedCount: 2 });
      expect(await rows()).toEqual({
        '2031-01-01': { source: 'API', isActive: false, adminOverride: false, name: '신정' },
        '2031-03-01': { source: 'API', isActive: false, adminOverride: true, name: '삼일절' },
        '2031-05-05': { source: 'MANUAL', isActive: true, adminOverride: false, name: '수동' },
        '2031-06-06': { source: 'API', isActive: false, adminOverride: false, name: '현충일' },
      });

      // Admin re-activates a source-removed row: override wins even when the source returns nothing.
      await updateHoliday(db, admin, '2031-06-06', { isActive: true }, clock, bus);
      // 신정 comes back in the source → re-activated (it was deactivated by sync, not by an admin).
      respond([item(20310101, '신정')]);
      await syncPublicHolidaysFromApi(db, 'key', 2031, clock, bus);
      const after = await rows();
      expect(after['2031-01-01']!.isActive).toBe(true);
      expect(after['2031-03-01']!.isActive).toBe(false);
      expect(after['2031-06-06']!.isActive).toBe(true);

      // A non-"00" result (e.g. auth error) fails without touching existing rows.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ response: { header: { resultCode: '30', resultMsg: 'SERVICE KEY IS NOT REGISTERED' } } }))),
      );
      await expect(syncPublicHolidaysFromApi(db, 'key', 2031, clock, bus)).rejects.toMatchObject({ statusCode: 502, code: 'HOLIDAY_SYNC_FAILED', message: expect.stringMatching(/30/) });
      respond('');
      await syncPublicHolidaysFromApi(db, 'key', 2031, clock, bus);
      // Empty source (items === '') deactivates every non-overridden API row.
      const empty = await rows();
      expect(empty['2031-01-01']!.isActive).toBe(false);
      expect(empty['2031-06-06']!.isActive).toBe(true);
      expect(empty['2031-05-05']!.isActive).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('expire-pending-payments bumps version and logs INCREMENTAL order expiry', async () => {
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-PEND01',
        branchId,
        reservedDate: '2026-12-20',
        slotTime: '18:00:00',
        reservedAt: new Date('2026-12-20T09:00:00Z'),
        pax: 10,
        guestName: 'P',
        guestEmail: 'p@example.com',
        guestPhone: '+14155550001',
        status: 'PENDING_PAYMENT',
        pendingExpiresAt: daysAgo(0.01),
      })
      .returning();
    const [c] = await db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-CONF01',
        branchId,
        reservedDate: '2026-12-20',
        slotTime: '19:00:00',
        reservedAt: new Date('2026-12-20T10:00:00Z'),
        pax: 10,
        guestName: 'C',
        guestEmail: 'c@example.com',
        guestPhone: '+14155550002',
        status: 'CONFIRMED',
      })
      .returning();
    const [inc] = await db
      .insert(reservationPayments)
      .values({
        reservationId: c!.id,
        paymentKind: 'INCREMENTAL',
        authorizedAmount: '200',
        status: 'CREATED',
        pendingExpiresAt: daysAgo(0.01),
      })
      .returning();

    const res = await expirePendingPaymentsJob(db, clock, new AppEventBus());
    expect(res).toEqual({ expiredReservations: 1, expiredIncremental: 1 });
    const [after] = await db.select().from(reservations).where(eq(reservations.id, r!.id));
    expect(after).toMatchObject({ status: 'EXPIRED', version: 2 });
    const [incLog] = await db.select().from(activityLogs).where(eq(activityLogs.targetId, inc!.id));
    expect(incLog).toMatchObject({ actorType: 'SYSTEM', action: 'PAYMENT_EXPIRE', targetType: 'PAYMENT' });
    const [conf] = await db.select().from(reservations).where(eq(reservations.id, c!.id));
    expect(conf!.status).toBe('CONFIRMED');
    expect(await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'X'))).toHaveLength(0);
  });
});
