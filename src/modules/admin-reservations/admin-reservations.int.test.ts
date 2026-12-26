import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  bookingPolicy,
  activityLogs,
  adminUsers,
  branches,
  outboxJobs,
  reservations,
  slotOverrides,
  telegramChannels,
  telegramLogs,
  userBranchPermissions,
} from '../../infra/db/schema/index.js';
import { createAdminSession } from '../auth/session.js';
import { seedDatabase } from '../branches/seed.js';
import { addDaysYmd, formatKstDate } from '../slots/policy.js';
import { NINE_PLUS_DEPOSIT_TIERS } from '../../test-support/harness.js';

describe('Admin reservation management APIs (PostgreSQL integration)', () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;

  let adminCookie: string;
  let managerCookie: string;
  let viewerCookie: string;
  let jongnoId: string;
  let centralId: string;

  const env = loadEnv(fixtureEnvSource);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    // These cases pin the 9+ tiers (8 = no deposit): no 5-8 tier.
    await db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });
    await seedDatabase(db, null);

    // 2026-12-24 09:00 KST
    clock = new FixedClockAdapter('2026-12-24T00:00:00.000Z');
    app = await buildApp({
      env,
      db,
      checkDb: database.ping,
      adapters: { clock, oauth: new FakeOAuthAdapter() },
      logger: false,
    });

    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno')).limit(1);
    const [central] = await db
      .select()
      .from(branches)
      .where(eq(branches.slug, 'myeongdong-central'))
      .limit(1);
    jongnoId = jongno!.id;
    centralId = central!.id;

    const [admin] = await db
      .insert(adminUsers)
      .values({ email: 'admin@w.com', name: 'Super Admin', role: 'ADMIN', approvalStatus: 'APPROVED' })
      .returning();
    const [manager] = await db
      .insert(adminUsers)
      .values({
        email: 'mgr@w.com',
        name: 'Jongno Manager',
        role: 'MANAGER',
        approvalStatus: 'APPROVED',
      })
      .returning();
    const [viewer] = await db
      .insert(adminUsers)
      .values({
        email: 'view@w.com',
        name: 'Jongno Viewer',
        role: 'VIEWER',
        approvalStatus: 'APPROVED',
      })
      .returning();

    await db.insert(userBranchPermissions).values([
      { userId: manager!.id, branchId: jongnoId },
      { userId: viewer!.id, branchId: jongnoId },
    ]);

    const now = clock.now();
    const aSess = await createAdminSession(db, { userId: admin!.id, now });
    const mSess = await createAdminSession(db, { userId: manager!.id, now });
    const vSess = await createAdminSession(db, { userId: viewer!.id, now });

    adminCookie = `${env.SESSION_COOKIE_NAME}=${aSess.rawToken}`;
    managerCookie = `${env.SESSION_COOKIE_NAME}=${mSess.rawToken}`;
    viewerCookie = `${env.SESSION_COOKIE_NAME}=${vSess.rawToken}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  const adminHeaders = (cookie: string, extra: Record<string, string> = {}) => ({
    cookie,
    origin: env.CONSOLE_ORIGIN,
    ...extra,
  });

  it('creates manual reservation with idempotency & overbooking, enforces RBAC & branch scope', async () => {
    const payload = {
      branchId: jongnoId,
      reservedDate: '2026-12-26',
      slotTime: '18:00',
      pax: 85,
      guestName: 'ABC Travel Group',
      guestEmail: 'ops@abctravel.example',
      guestPhone: '+81312345678',
      locale: 'en', // legacy field: stripped, not rejected
      internalNotes: 'Phone booking',
      allowOverbooking: true,
      reason: 'Large tour group phone booking',
    };

    // VIEWER cannot create
    const viewerAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(viewerCookie, { 'idempotency-key': randomUUID() }),
      payload,
    });
    expect(viewerAttempt.statusCode).toBe(403);

    // MANAGER cannot create for unassigned branch
    const wrongBranch = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(managerCookie, { 'idempotency-key': randomUUID() }),
      payload: { ...payload, branchId: centralId },
    });
    expect(wrongBranch.statusCode).toBe(403);
    expect(wrongBranch.json().error.code).toBe('FORBIDDEN_BRANCH');

    // MANAGER creates with idempotency key
    const idemKey = randomUUID();
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(managerCookie, { 'idempotency-key': idemKey }),
      payload,
    });
    expect(res1.statusCode).toBe(201);
    const created = res1.json().data;
    expect(created.status).toBe('CONFIRMED');
    expect(created.pax).toBe(85);
    // Tiers end at 79 (console table): an over-limit staff party is in no tier, so no deposit (it was $800 by the old formula).
    expect(created).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0 });

    // Replay returns same reservation
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(managerCookie, { 'idempotency-key': idemKey }),
      payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.json().data.id).toBe(created.id);

    // Same guest (email or phone) with an upcoming active reservation → blocked, like public booking.
    for (const dup of [
      { guestEmail: 'OPS@abctravel.example', guestPhone: '+81399999999' },
      { guestEmail: 'other@abctravel.example', guestPhone: '+81312345678' },
    ]) {
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/reservations',
        headers: adminHeaders(managerCookie, { 'idempotency-key': randomUUID() }),
        payload: { ...payload, ...dup, reservedDate: '2026-12-27' },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');
    }
  });

  it('lists, searches, filters unread per user, serves month/week calendar, and marks read', async () => {
    const listBefore = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?search=ABC%20Travel&unreadOnly=true',
      headers: { cookie: viewerCookie },
    });
    expect(listBefore.statusCode).toBe(200);
    expect(listBefore.json().data.length).toBe(1);
    const resId = listBefore.json().data[0].id as string;
    expect(listBefore.json().data[0].isRead).toBe(false);

    // VIEWER marks read (idempotent) -> does NOT affect ADMIN
    const readRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${resId}/read`,
      headers: adminHeaders(viewerCookie),
    });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json().data.isRead).toBe(true);

    const viewerUnread = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?search=ABC%20Travel&unreadOnly=true',
      headers: { cookie: viewerCookie },
    });
    expect(viewerUnread.json().data.length).toBe(0);

    const adminDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${resId}`,
      headers: { cookie: adminCookie },
    });
    expect(adminDetail.statusCode).toBe(200);
    expect(adminDetail.json().data.isRead).toBe(false);

    // Calendar month & week
    const monthCal = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/calendar?view=month&dateFrom=2026-12-01&dateTo=2026-12-31',
      headers: { cookie: viewerCookie },
    });
    expect(monthCal.statusCode).toBe(200);
    expect(monthCal.json().data.days.length).toBeGreaterThanOrEqual(1);

    const weekCal = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/calendar?view=week&dateFrom=2026-12-21&dateTo=2026-12-27',
      headers: { cookie: viewerCookie },
    });
    expect(weekCal.statusCode).toBe(200);
    expect(weekCal.json().data.days[0].slots[0].reservations[0].guestName).toBe('ABC Travel Group');
  });

  it('read-all marks every visible unread reservation for the caller only, within branch scope and branchIds', async () => {
    const central = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        branchId: centralId,
        reservedDate: '2026-12-26',
        slotTime: '18:00',
        pax: 2,
        guestName: 'Read All Central',
        guestEmail: 'readall-central@example.com',
        guestPhone: '+14155550777',
      },
    });
    expect(central.statusCode, central.body).toBe(201);
    const centralResId = central.json().data.id as string;
    const unread = async (cookie: string) =>
      (
        (
          await app.inject({ method: 'GET', url: '/api/v1/admin/reservations?unreadOnly=true&pageSize=100', headers: { cookie } })
        ).json().data as Array<{ id: string }>
      ).map((r) => r.id);
    const readAll = (cookie: string, query = '') =>
      app.inject({ method: 'POST', url: `/api/v1/admin/reservations/read-all${query}`, headers: adminHeaders(cookie) });

    // An unassigned branch in branchIds is rejected like the list.
    const forbidden = await readAll(managerCookie, `?branchIds=${centralId}`);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN_BRANCH');

    const managerUnreadBefore = await unread(managerCookie);
    expect(managerUnreadBefore.length).toBeGreaterThan(0);
    const adminUnreadBefore = await unread(adminCookie);
    // The manager's reservations are unread for the ADMIN too (shared rows, separate read state).
    for (const id of managerUnreadBefore) expect(adminUnreadBefore).toContain(id);
    const first = await readAll(managerCookie);
    expect(first.statusCode).toBe(200);
    expect(first.json().data.markedCount).toBeGreaterThan(0);
    expect(await unread(managerCookie)).toEqual([]);
    expect((await readAll(managerCookie)).json().data.markedCount).toBe(0);

    // Per admin: another admin's read state is untouched, even for the very reservations the manager just read.
    const adminUnread = await unread(adminCookie);
    expect(adminUnread.sort()).toEqual(adminUnreadBefore.sort());
    expect(adminUnread).toContain(centralResId);
    // branchIds narrows the ADMIN's own read-all.
    expect((await readAll(adminCookie, `?branchIds=${jongnoId}`)).statusCode).toBe(200);
    expect(await unread(adminCookie)).toEqual([centralResId]);
  });

  it('filters by derived telegramStatus and exposes deposit outbox job state on detail', async () => {
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?search=ABC%20Travel',
      headers: { cookie: adminCookie },
    });
    const resId = list.json().data[0].id as string;
    const t0 = new Date('2026-12-24T00:00:00.000Z');
    const t1 = new Date('2026-12-24T00:01:00.000Z');
    // BRANCH: SENT then FAILED (latest wins), HQ: SENT -> PARTIAL_FAILED
    await db.insert(telegramLogs).values([
      { reservationId: resId, targetType: 'BRANCH', chatId: 'b', eventType: 'X', status: 'SENT', sentAt: t0, createdAt: t0 },
      { reservationId: resId, targetType: 'BRANCH', chatId: 'b', eventType: 'X', status: 'FAILED', createdAt: t1 },
      { reservationId: resId, targetType: 'HQ', chatId: 'h', eventType: 'X', status: 'SENT', sentAt: t0, createdAt: t0 },
    ]);

    const failed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?telegramStatus=FAILED,PARTIAL_FAILED',
      headers: { cookie: adminCookie },
    });
    expect(failed.statusCode).toBe(200);
    expect(failed.json().data.map((r: { id: string }) => r.id)).toEqual([resId]);
    expect(failed.json().data[0].telegramStatus).toBe('PARTIAL_FAILED');

    const onlyFailed = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?telegramStatus=FAILED',
      headers: { cookie: adminCookie },
    });
    expect(onlyFailed.json().data).toHaveLength(0);

    const skipped = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?telegramStatus=SKIPPED,PENDING,SENT',
      headers: { cookie: adminCookie },
    });
    expect(skipped.json().data.some((r: { id: string }) => r.id === resId)).toBe(false);

    const bad = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reservations?telegramStatus=NOPE',
      headers: { cookie: adminCookie },
    });
    expect(bad.statusCode).toBe(400);

    await db.insert(outboxJobs).values([
      {
        jobType: 'PAYMENT_VOID',
        reservationId: resId,
        payloadJson: {},
        requestKey: `test-void-${resId}`,
        status: 'DEAD',
        attempts: 8,
        lastError: 'PAYPAL 500',
        createdAt: t0,
      },
      {
        jobType: 'EMAIL_SEND',
        reservationId: resId,
        payloadJson: {},
        requestKey: `test-mail-${resId}`,
        status: 'DONE',
        createdAt: t1,
      },
    ]);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${resId}`,
      headers: { cookie: viewerCookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.depositJobs).toEqual([
      expect.objectContaining({
        paymentJobType: 'PAYMENT_VOID',
        status: 'DEAD',
        attempts: 8,
        lastError: 'PAYPAL 500',
        paymentId: null,
      }),
    ]);
    await db.delete(outboxJobs).where(eq(outboxJobs.requestKey, `test-void-${resId}`));
    await db.delete(outboxJobs).where(eq(outboxJobs.requestKey, `test-mail-${resId}`));
  });

  it('derives telegramStatus without logs from the TELEGRAM_SEND outbox job (none → SKIPPED, ≤1m → PENDING, >1m → FAILED)', async () => {
    const now = Date.now(); // list derivation uses wall-clock time, not the injected clock
    const mk = async (code: string) => {
      const [r] = await db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: jongnoId,
          reservedDate: '2026-12-28',
          slotTime: '12:00:00',
          reservedAt: new Date('2026-12-28T12:00:00+09:00'),
          pax: 2,
          guestName: `Tg Probe ${code}`,
          guestEmail: `${code.toLowerCase()}@example.com`,
          guestPhone: '+14155550000',
          status: 'CONFIRMED',
        })
        .returning();
      return r!.id;
    };
    const none = await mk('WBJ-TGNONE');
    const fresh = await mk('WBJ-TGFRSH');
    const stale = await mk('WBJ-TGSTAL');
    await db.insert(outboxJobs).values([
      { jobType: 'TELEGRAM_SEND', reservationId: fresh, payloadJson: {}, requestKey: `tg-${fresh}`, createdAt: new Date(now - 30_000) },
      { jobType: 'TELEGRAM_SEND', reservationId: stale, payloadJson: {}, requestKey: `tg-${stale}`, createdAt: new Date(now - 5 * 60_000) },
    ]);

    const statusOf = async (filter?: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/reservations?search=Tg%20Probe${filter ? `&telegramStatus=${filter}` : ''}`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      return new Map((res.json().data as Array<{ id: string; telegramStatus: string }>).map((r) => [r.id, r.telegramStatus]));
    };
    const all = await statusOf();
    expect([all.get(none), all.get(fresh), all.get(stale)]).toEqual(['SKIPPED', 'PENDING', 'FAILED']);
    // SQL filter mirrors the row derivation.
    expect([...(await statusOf('SKIPPED')).keys()]).toEqual([none]);
    expect([...(await statusOf('PENDING')).keys()]).toEqual([fresh]);
    expect([...(await statusOf('FAILED')).keys()]).toEqual([stale]);
  });

  it('updates reservation with optimistic lock, enforces NO_SHOW window & ADMIN restore, and transfers branch', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        branchId: jongnoId,
        reservedDate: '2026-12-24',
        slotTime: '18:00',
        pax: 4,
        guestName: 'Jane Doe',
        guestEmail: 'jane@example.com',
        guestPhone: '+14155550199',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const id = createRes.json().data.id as string;

    // Rejects branchId/notes in PATCH
    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(managerCookie),
      payload: { version: 1, notes: 'cannot edit' },
    });
    expect(badPatch.statusCode).toBe(400);

    // Valid PATCH increments version to 2
    const okPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(managerCookie),
      payload: { version: 1, pax: 6, internalNotes: 'Window seat' },
    });
    expect(okPatch.statusCode).toBe(200);
    expect(okPatch.json().data.version).toBe(2);
    expect(okPatch.json().data.pax).toBe(6);

    // Stale version fails with 409 VERSION_CONFLICT
    const stalePatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(managerCookie),
      payload: { version: 1, pax: 5 },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error.code).toBe('VERSION_CONFLICT');

    // NO_SHOW before visit+10m fails with NO_SHOW_WINDOW_INVALID
    const earlyNoShow = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: adminHeaders(managerCookie),
      payload: { version: 2, status: 'NO_SHOW' },
    });
    expect(earlyNoShow.statusCode).toBe(409);
    expect(earlyNoShow.json().error.code).toBe('NO_SHOW_WINDOW_INVALID');

    // Advance clock to 2026-12-24 18:15 KST (09:15 UTC) -> NO_SHOW succeeds
    clock.set('2026-12-24T09:15:00.000Z');
    const okNoShow = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: adminHeaders(managerCookie),
      payload: { version: 2, status: 'NO_SHOW', reason: 'No show after 15m' },
    });
    expect(okNoShow.statusCode).toBe(200);
    expect(okNoShow.json().data.status).toBe('NO_SHOW');

    // MANAGER cannot restore NO_SHOW -> CONFIRMED; ADMIN can with reason
    const mgrRestore = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: adminHeaders(managerCookie),
      payload: { version: 3, status: 'CONFIRMED', reason: 'Arrived late' },
    });
    expect(mgrRestore.statusCode).toBe(403);

    const adminRestore = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: adminHeaders(adminCookie),
      payload: { version: 3, status: 'CONFIRMED', reason: 'Arrived late' },
    });
    expect(adminRestore.statusCode).toBe(200);
    expect(adminRestore.json().data.status).toBe('CONFIRMED');

    // Transfer: MANAGER without target branch gets FORBIDDEN_BRANCH
    const mgrTransfer = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id}/transfer`,
      headers: adminHeaders(managerCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        version: 4,
        targetBranchId: centralId,
        reservedDate: '2026-12-25',
        slotTime: '19:00',
        reason: 'Customer asked to move to Myeongdong Central',
      },
    });
    expect(mgrTransfer.statusCode).toBe(403);
    expect(mgrTransfer.json().error.code).toBe('FORBIDDEN_BRANCH');

    // ADMIN transfers atomically to myeongdong-central
    const adminTransfer = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id}/transfer`,
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        version: 4,
        targetBranchId: centralId,
        reservedDate: '2026-12-25',
        slotTime: '19:00',
        reason: 'Customer asked to move to Myeongdong Central',
      },
    });
    expect(adminTransfer.statusCode).toBe(201);
    const moved = adminTransfer.json().data;
    expect(moved.branchId).toBe(centralId);
    expect(moved.transferredFrom.id).toBe(id);

    const oldDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${id}`,
      headers: { cookie: adminCookie },
    });
    expect(oldDetail.json().data.status).toBe('CANCELLED');
    expect(oldDetail.json().data.transferredTo.id).toBe(moved.id);

    const logs = await db
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.action, 'RESERVATION_TRANSFER'));
    expect(logs.length).toBe(2);
    // 예약 알림 reads the transfer like the branch channels: 취소 on the old reservation, 신규 on the new one.
    const feed = await app.inject({ method: 'GET', url: '/api/v1/admin/notifications/activity?limit=50', headers: { cookie: adminCookie } });
    const types = Object.fromEntries(
      feed.json().data.items.filter((i: { action: string }) => i.action === 'RESERVATION_TRANSFER').map((i: { reservationId: string; changeType: string }) => [i.reservationId, i.changeType]),
    );
    expect(types).toEqual({ [id]: 'CANCELLED', [moved.id]: 'CREATED' });
  });
  it('duplicate suspects: upcoming CONFIRMED only, ignores masked rows and empty phones; chip ignores the date range', async () => {
    // The list query uses wall-clock "today" (KST), so dates are relative to it.
    const today = formatKstDate(new Date());
    const future = addDaysYmd(today, 20);
    const past = addDaysYmd(today, -20);
    const mk = async (code: string, date: string, email: string, phone: string, anonymized = false) => {
      const [r] = await db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: jongnoId,
          reservedDate: date,
          slotTime: '12:00:00',
          reservedAt: new Date(`${date}T12:00:00+09:00`),
          pax: 2,
          guestName: `DupProbe ${code}`,
          guestEmail: email,
          guestPhone: phone,
          status: 'CONFIRMED',
          ...(anonymized ? { anonymizedAt: new Date() } : {}),
        })
        .returning();
      return r!.id;
    };
    const a = await mk('WBJ-DUPAAA', future, 'same@example.com', '+14155550301');
    const b = await mk('WBJ-DUPBBB', future, 'SAME@example.com', '+14155550302');
    const c = await mk('WBJ-DUPCCC', future, 'c@example.com', '+14155550303');
    const d = await mk('WBJ-DUPDDD', past, 'd@example.com', '+14155550303'); // same phone, past visit
    const e = await mk('WBJ-DUPEEE', future, 'e@example.com', ''); // empty legacy phones
    const f = await mk('WBJ-DUPFFF', future, 'f@example.com', '');
    const g = await mk('WBJ-DUPGGG', future, 'masked@deleted.local', '', true);
    const h = await mk('WBJ-DUPHHH', future, 'masked@deleted.local', '', true);

    const list = async (extra = '') => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/reservations?search=DupProbe&pageSize=50${extra}`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { data: Array<{ id: string; isDuplicateSuspect: boolean }>; meta: { duplicateCount: number } };
    };
    const all = await list('&dateType=reserved');
    const flagged = new Set(all.data.filter((r) => r.isDuplicateSuspect).map((r) => r.id));
    expect([a, b, c, d, e, f, g, h].map((id) => flagged.has(id))).toEqual([true, true, false, false, false, false, false, false]);

    // A date range that excludes them all still counts and lists the upcoming duplicates.
    const outside = await list('&dateType=created&dateFrom=2020-01-01&dateTo=2020-01-02');
    expect(outside.meta.duplicateCount).toBe(2);
    expect((await list('&dateType=created&dateFrom=2020-01-01&dateTo=2020-01-02&duplicatesOnly=true')).data.map((r) => r.id).sort()).toEqual(
      [a, b].sort(),
    );

    // Groups join transitively: a~b by email, b~i by phone → one card; masked/empty/past never join.
    const i = await mk('WBJ-DUPIII', future, 'i@example.com', '+14155550302');
    const j = await mk('WBJ-DUPJJJ', future, 'j@example.com', '+14155550309');
    const k = await mk('WBJ-DUPKKK', future, 'k@example.com', '+14155550309');
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/reservations/duplicate-groups', headers: { cookie: adminCookie } });
    expect(res.statusCode).toBe(200);
    const groups = (res.json() as { data: Array<{ matchedEmails: string[]; matchedPhones: string[]; reservations: Array<{ id: string }> }> }).data.filter((gr) =>
      gr.reservations.some((r) => [a, j].includes(r.id)),
    );
    const byIds = groups.map((gr) => ({ ids: gr.reservations.map((r) => r.id).sort(), emails: gr.matchedEmails, phones: gr.matchedPhones }));
    expect(byIds).toContainEqual({ ids: [a, b, i].sort(), emails: ['same@example.com', 'SAME@example.com'], phones: ['+14155550302'] });
    expect(byIds).toContainEqual({ ids: [j, k].sort(), emails: [], phones: ['+14155550309'] });
    expect(groups.flatMap((gr) => gr.reservations.map((r) => r.id))).not.toEqual(expect.arrayContaining([c]));
  });

  it('VISITED (방문완료): CONFIRMED from visit time + 10 min, filterable apart from CONFIRMED (before visit + 10 min)', async () => {
    const mk = async (code: string, reservedAt: Date, status: 'CONFIRMED' | 'NO_SHOW' = 'CONFIRMED') => {
      const date = formatKstDate(reservedAt);
      const [r] = await db
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: jongnoId,
          reservedDate: date,
          slotTime: new Date(reservedAt.getTime() + 9 * 3_600_000).toISOString().slice(11, 19),
          reservedAt,
          pax: 2,
          guestName: `VisitProbe ${code}`,
          guestEmail: `${code.toLowerCase()}@example.com`,
          guestPhone: '',
          status,
        })
        .returning();
      return r!.id;
    };
    // The list uses wall-clock now; 1 min margins keep the boundary stable during the request.
    const now = Date.now();
    const before = await mk('WBJ-VISBEF', new Date(now - 9 * 60_000)); // visit + 10 min still ahead
    const after = await mk('WBJ-VISAFT', new Date(now - 11 * 60_000)); // visit + 10 min passed
    const noShow = await mk('WBJ-VISNOS', new Date(now - 11 * 60_000), 'NO_SHOW');

    const list = async (status?: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/reservations?search=VisitProbe&pageSize=50${status ? `&status=${status}` : ''}`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      const rows = (res.json() as { data: Array<{ id: string; status: string; displayStatus: string }> }).data;
      return Object.fromEntries(rows.map((r) => [r.id, `${r.status}/${r.displayStatus}`]));
    };
    expect(await list()).toEqual({
      [before]: 'CONFIRMED/CONFIRMED',
      [after]: 'CONFIRMED/VISITED',
      [noShow]: 'NO_SHOW/NO_SHOW',
    });
    expect(Object.keys(await list('CONFIRMED'))).toEqual([before]);
    expect(Object.keys(await list('VISITED'))).toEqual([after]);
    expect(Object.keys(await list('CONFIRMED,VISITED')).sort()).toEqual([before, after].sort());
    expect(Object.keys(await list('VISITED,NO_SHOW')).sort()).toEqual([after, noShow].sort());

    const detail = await app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${after}`, headers: { cookie: adminCookie } });
    expect(detail.json().data).toMatchObject({ status: 'CONFIRMED', displayStatus: 'VISITED' });

    // Calendar uses the injected clock (2026-12-24 09:00 KST): 08:50 visit is exactly at the boundary -> VISITED.
    clock.set('2026-12-24T00:00:00.000Z');
    const atBoundary = await mk('WBJ-VISCB1', new Date('2026-12-24T08:50:00+09:00'));
    const justBefore = await mk('WBJ-VISCB2', new Date('2026-12-24T08:51:00+09:00'));
    const cal = async (status?: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/calendar?view=day&dateFrom=2026-12-24&dateTo=2026-12-24${status ? `&status=${status}` : ''}`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      const days = (res.json() as { data: { days: Array<{ slots: Array<{ reservations: Array<{ id: string; displayStatus: string }> }> }> } }).data.days;
      const chips = days.flatMap((d) => d.slots.flatMap((sl) => sl.reservations));
      return Object.fromEntries(chips.filter((c) => [atBoundary, justBefore].includes(c.id)).map((c) => [c.id, c.displayStatus]));
    };
    expect(await cal()).toEqual({ [atBoundary]: 'VISITED', [justBefore]: 'CONFIRMED' });
    expect(await cal('CONFIRMED')).toEqual({ [justBefore]: 'CONFIRMED' });
    expect(await cal('VISITED')).toEqual({ [atBoundary]: 'VISITED' });
  });

  it('restores CANCELLED -> CONFIRMED (ADMIN + reason, slot re-check) and notifies customer + staff', async () => {
    clock.set('2026-12-20T00:00:00.000Z');
    await db.update(branches).set({ telegramChatId: '-100jongno' }).where(eq(branches.id, jongnoId));
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        branchId: jongnoId,
        reservedDate: '2026-12-29',
        slotTime: '18:00',
        pax: 2,
        guestName: 'Restore Guest',
        guestEmail: 'restore@example.com',
        guestPhone: '+14155550177',
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id as string;
    const status = (cookie: string, version: number, st: string, reason?: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${id}/status`,
        headers: adminHeaders(cookie),
        payload: { version, status: st, ...(reason ? { reason } : {}) },
      });

    expect((await status(managerCookie, 1, 'CANCELLED', 'Guest called')).statusCode).toBe(200);
    expect((await status(managerCookie, 2, 'CONFIRMED', 'Mistake')).statusCode).toBe(403);
    expect((await status(adminCookie, 2, 'CONFIRMED')).statusCode).toBe(400);

    // Slot closed meanwhile -> SLOT_FULL, nothing changes
    await db.insert(slotOverrides).values({ branchId: jongnoId, overrideDate: '2026-12-29', slotTime: '18:00:00', capacity: 0 });
    const full = await status(adminCookie, 2, 'CONFIRMED', 'Mistake');
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe('SLOT_FULL');
    await db.delete(slotOverrides).where(eq(slotOverrides.overrideDate, '2026-12-29'));

    const restored = await status(adminCookie, 2, 'CONFIRMED', 'Cancelled by mistake');
    expect(restored.statusCode).toBe(200);
    expect(restored.json().data.status).toBe('CONFIRMED');
    const [row] = await db.select().from(reservations).where(eq(reservations.id, id));
    expect(row!.cancelledAt).toBeNull();
    expect(row!.cancelReason).toBeNull();

    const jobs = await db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, id)).orderBy(outboxJobs.createdAt);
    const mails = jobs.filter((j) => j.jobType === 'EMAIL_SEND').map((j) => (j.payloadJson as { systemTemplateCode: string }).systemTemplateCode);
    expect(mails).toEqual(['BOOKING_CONFIRMED', 'BOOKING_CANCELLED', 'BOOKING_CONFIRMED']);
    const restoreTg = jobs.filter((j) => j.jobType === 'TELEGRAM_SEND' && (j.payloadJson as { eventType: string }).eventType === 'BOOKING_RESTORED');
    expect(restoreTg.length).toBeGreaterThan(0);
    expect((restoreTg[0]!.payloadJson as { text: string }).text).toContain('] 취소 복구');
  });

  it('keeps one upcoming reservation per guest on restore, phone edit and email correction', async () => {
    clock.set('2026-12-20T00:00:00.000Z');
    const create = async (email: string, phone: string, slotTime: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/reservations',
        headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
        payload: { branchId: jongnoId, reservedDate: '2026-12-30', slotTime, pax: 2, guestName: 'Dup Guest', guestEmail: email, guestPhone: phone },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data.id as string;
    };
    const conflict = (res: { statusCode: number; json: () => { error: { code: string } } }) => {
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('ACTIVE_RESERVATION_EXISTS');
    };

    // Cancelled, then the guest booked again: restoring the old one would make two.
    const old = await create('rebook@example.com', '+14155550601', '18:00');
    const cancel = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${old}/status`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, status: 'CANCELLED', reason: 'Guest called' },
    });
    expect(cancel.statusCode).toBe(200);
    await create('rebook@example.com', '+14155550601', '18:30');
    conflict(
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${old}/status`,
        headers: adminHeaders(adminCookie),
        payload: { version: 2, status: 'CONFIRMED', reason: 'Mistake' },
      }),
    );

    // Another guest: changing the phone or correcting the email onto the first guest's contact is blocked.
    const other = await create('other-guest@example.com', '+14155550602', '19:00');
    conflict(
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${other}`,
        headers: adminHeaders(adminCookie),
        payload: { version: 1, guestPhone: '+14155550601' },
      }),
    );
    conflict(
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/reservations/${other}/email/correct-and-resend`,
        headers: adminHeaders(adminCookie),
        payload: { newEmail: 'REBOOK@example.com' },
      }),
    );
    // Own contact edits still work.
    const ok = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${other}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, guestPhone: '+14155550603' },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('enqueues customer mail + branch/HQ telegram for admin create/update/cancel/no-show/transfer', async () => {
    clock.set('2026-12-24T00:00:00.000Z');
    await db.update(branches).set({ telegramChatId: '-100jongno' }).where(eq(branches.id, jongnoId));
    await db.update(branches).set({ telegramChatId: '-100central' }).where(eq(branches.id, centralId));
    await db
      .insert(telegramChannels)
      .values({ code: 'HQ', chatId: '-100hq' })
      .onConflictDoUpdate({ target: telegramChannels.code, set: { chatId: '-100hq' } });

    const jobsFor = async (reservationId: string) => {
      const rows = await db
        .select()
        .from(outboxJobs)
        .where(eq(outboxJobs.reservationId, reservationId))
        .orderBy(outboxJobs.createdAt);
      return rows.map((r) => ({ type: r.jobType, p: r.payloadJson as Record<string, string> }));
    };
    const emails = (jobs: Awaited<ReturnType<typeof jobsFor>>) =>
      jobs.filter((j) => j.type === 'EMAIL_SEND').map((j) => j.p.systemTemplateCode);
    const telegrams = (jobs: Awaited<ReturnType<typeof jobsFor>>) =>
      jobs.filter((j) => j.type === 'TELEGRAM_SEND');

    // Create -> BOOKING_CONFIRMED + [신규] to BRANCH + HQ, console deep link
    const createKey = randomUUID();
    const createPayload = {
      branchId: jongnoId,
      reservedDate: '2026-12-28',
      slotTime: '19:00',
      pax: 4,
      guestName: 'Notify Guest',
      guestEmail: 'notify@example.com',
      guestPhone: '+14155550123',
      allowOverbooking: true,
      reason: 'Phone booking',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': createKey }),
      payload: createPayload,
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id as string;
    let jobs = await jobsFor(id);
    expect(emails(jobs)).toEqual(['BOOKING_CONFIRMED']);
    expect(jobs.find((j) => j.type === 'EMAIL_SEND')!.p.to).toBe('notify@example.com');
    let tg = telegrams(jobs);
    expect(tg.map((j) => j.p.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(tg.every((j) => j.p.eventType === 'BOOKING_CONFIRMED')).toBe(true);
    expect(tg[0]!.p.text).toContain('] 신규 예약');
    expect(tg[0]!.p.text).toContain(`${env.CONSOLE_ORIGIN.replace(/\/$/, '')}/reservations/${id}`);

    // Idempotent replay does not enqueue again
    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': createKey }),
      payload: createPayload,
    });
    expect((await jobsFor(id)).length).toBe(3);

    // Memo-only update -> nothing
    const memo = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, internalNotes: 'VIP', privateNotes: 'secret' },
    });
    expect(memo.statusCode).toBe(200);
    expect((await jobsFor(id)).length).toBe(3);

    // English-only guest name on admin create/edit (reservation-api.md 1); unchanged legacy names still save
    const koCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: { ...createPayload, guestName: '홍길동 123', guestEmail: 'ko@example.com' },
    });
    expect(koCreate.statusCode).toBe(400);
    expect(koCreate.json().error.code).toBe('VALIDATION_ERROR');
    const koEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 2, guestName: '홍길동' },
    });
    expect(koEdit.statusCode).toBe(400);
    const legacyCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: { ...createPayload, guestName: 'Legacy Guest', guestEmail: 'legacy@example.com', guestPhone: '+14155550124' },
    });
    const legacyId = legacyCreated.json().data.id as string;
    await db.update(reservations).set({ guestName: '레거시 고객' }).where(eq(reservations.id, legacyId));
    const legacyEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${legacyId}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, guestName: '레거시 고객', internalNotes: 'legacy row' },
    });
    expect(legacyEdit.statusCode).toBe(200);
    expect(legacyEdit.json().data.guestName).toBe('레거시 고객');

    // Guest name change -> BOOKING_MODIFIED mail only (no telegram)
    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 2, guestName: 'Notify Guest Two' },
    });
    expect(rename.statusCode).toBe(200);
    jobs = await jobsFor(id);
    expect(emails(jobs)).toEqual(['BOOKING_CONFIRMED', 'BOOKING_MODIFIED']);
    expect(telegrams(jobs).length).toBe(2);

    // Pax change -> BOOKING_MODIFIED + [변경] with diff to BRANCH + HQ
    const paxChange = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}`,
      headers: adminHeaders(adminCookie),
      payload: { version: 3, pax: 5, allowOverbooking: true, reason: 'More guests' },
    });
    expect(paxChange.statusCode).toBe(200);
    jobs = await jobsFor(id);
    expect(emails(jobs)).toEqual(['BOOKING_CONFIRMED', 'BOOKING_MODIFIED', 'BOOKING_MODIFIED']);
    tg = telegrams(jobs).filter((j) => j.p.text!.includes('] 예약 변경'));
    expect(tg.map((j) => j.p.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(tg[0]!.p.text).toContain('- 변경 항목: 인원');
    expect(tg[0]!.p.text).toContain('- 인원: <s>4명</s> → 5명');
    const paxMail = jobs.filter((j) => j.type === 'EMAIL_SEND').at(-1)!.p.html!;
    expect(paxMail).toContain('What changed');
    expect(paxMail).toMatch(/Guests<\/td><td[^>]*><s[^>]*>4<\/s> → <strong>5<\/strong>/);
    expect(tg[0]!.p.text).toContain('관리자메모');
    expect(tg[0]!.p.text).not.toContain('secret');

    // Transfer -> one BOOKING_TRANSFERRED mail (new id), [취소] old branch, [신규] new branch, one HQ [지점 이동]
    const transfer = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id}/transfer`,
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        version: 4,
        targetBranchId: centralId,
        allowOverbooking: true,
        reason: 'Move to central',
      },
    });
    expect(transfer.statusCode).toBe(201);
    const newId = transfer.json().data.id as string;
    const oldJobs = (await jobsFor(id)).slice(7);
    expect(oldJobs).toHaveLength(1);
    expect(oldJobs[0]!.p).toMatchObject({
      targetType: 'BRANCH',
      chatId: '-100jongno',
      eventType: 'BOOKING_TRANSFERRED',
    });
    expect(oldJobs[0]!.p.text).toContain('] 예약 취소');
    expect(oldJobs[0]!.p.text).toContain('으로 이동');
    const newJobs = await jobsFor(newId);
    expect(emails(newJobs)).toEqual(['BOOKING_TRANSFERRED']);
    const newTg = telegrams(newJobs);
    expect(newTg).toHaveLength(2);
    const branchTg = newTg.find((j) => j.p.targetType === 'BRANCH')!;
    expect(branchTg.p.chatId).toBe('-100central');
    expect(branchTg.p.text).toContain('] 신규 예약');
    expect(branchTg.p.text).toContain('에서 이동');
    const hqTg = newTg.find((j) => j.p.targetType === 'HQ')!;
    expect(hqTg.p.text).toContain('] 지점 이동');
    expect(hqTg.p.text).toContain(created.json().data.reservationCode);
    expect(hqTg.p.text).toContain(`/reservations/${newId}`);

    // Admin cancel -> BOOKING_CANCELLED + [취소] to BRANCH + HQ
    const cancel = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${newId}/status`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, status: 'CANCELLED', reason: 'Guest called' },
    });
    expect(cancel.statusCode).toBe(200);
    const cancelJobs = (await jobsFor(newId)).slice(3);
    expect(emails(cancelJobs)).toEqual(['BOOKING_CANCELLED']);
    expect(telegrams(cancelJobs).map((j) => j.p.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(telegrams(cancelJobs)[0]!.p.text).toContain('] 예약 취소');

    // No-show -> [노쇼] to BRANCH + HQ, no customer mail
    const ns = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: { ...createPayload, reservedDate: '2026-12-24', slotTime: '10:00' },
    });
    expect(ns.statusCode).toBe(201);
    const nsId = ns.json().data.id as string;
    clock.set('2026-12-24T01:15:00.000Z');
    const noShow = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${nsId}/status`,
      headers: adminHeaders(adminCookie),
      payload: { version: 1, status: 'NO_SHOW' },
    });
    expect(noShow.statusCode).toBe(200);
    const nsJobs = (await jobsFor(nsId)).slice(3);
    expect(emails(nsJobs)).toEqual([]);
    expect(telegrams(nsJobs).map((j) => j.p.targetType).sort()).toEqual(['BRANCH', 'HQ']);
    expect(telegrams(nsJobs).every((j) => j.p.eventType === 'BOOKING_NO_SHOW')).toBe(true);
    expect(telegrams(nsJobs)[0]!.p.text).toContain('] 노쇼');
  }, 30_000); // many sequential requests; default 5s is tight under full-suite load
});
