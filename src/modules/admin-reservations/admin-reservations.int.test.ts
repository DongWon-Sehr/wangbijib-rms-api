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
  activityLogs,
  adminUsers,
  branches,
  userBranchPermissions,
} from '../../infra/db/schema/index.js';
import { createAdminSession } from '../auth/session.js';
import { seedDatabase } from '../branches/seed.js';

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
      locale: 'en',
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
    expect(created.depositStatus).toBe('NA');

    // Replay returns same reservation
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: adminHeaders(managerCookie, { 'idempotency-key': idemKey }),
      payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.json().data.id).toBe(created.id);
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
        locale: 'en',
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
  });
});
