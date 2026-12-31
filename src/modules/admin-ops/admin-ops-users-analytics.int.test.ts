import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { and, eq, isNull } from 'drizzle-orm';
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
import {
  activityLogs,
  adminSessions,
  adminUsers,
  emailLogs,
  reservationPayments,
  reservations,
  publicHolidays,
  telegramChannels,
  slotOverrides,
  userBranchPermissions,
  type AdminRole,
  type ApprovalStatus,
} from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession } from '../auth/session.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
const NOW = new Date('2026-12-05T01:00:00Z');

describe('Admin users, analytics, activity logs, branches, effective slots, bounces (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let adminCookie: string;
  let adminId: string;
  let seq = 0;
  const telegram = new FakeTelegramAdapter();

  const mutate = (cookie: string) => ({ cookie, origin: CONSOLE_ORIGIN });

  async function makeUser(
    role: AdminRole,
    approvalStatus: ApprovalStatus,
    branchIds: string[] = [],
  ): Promise<{ id: string; cookie: string }> {
    seq += 1;
    const [u] = await db
      .insert(adminUsers)
      .values({ email: `user${seq}@wangbijib.com`, name: `User ${seq}`, role, approvalStatus })
      .returning();
    if (branchIds.length) {
      await db.insert(userBranchPermissions).values(branchIds.map((branchId) => ({ userId: u!.id, branchId })));
    }
    const { rawToken } = await createAdminSession(db, { userId: u!.id, now: NOW });
    return { id: u!.id, cookie: `${COOKIE_NAME}=${rawToken}` };
  }

  async function activeSessions(userId: string) {
    return db
      .select()
      .from(adminSessions)
      .where(and(eq(adminSessions.userId, userId), isNull(adminSessions.revokedAt)));
  }

  async function lastLog(targetId: string) {
    const rows = await db.select().from(activityLogs).where(eq(activityLogs.targetId, targetId));
    return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
  }

  async function createBranch(slug: string, extra: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/branches',
      headers: mutate(adminCookie),
      payload: { slug, nameI18n: { en: slug, ko: `왕비집 ${slug}점` }, ...extra },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data as { id: string; bookingMode: string; operatingHours: unknown[] };
  }

  let resSeq = 0;
  async function insertReservation(
    branchId: string,
    values: Partial<typeof reservations.$inferInsert> & { reservedDate: string; slotTime: string },
  ) {
    resSeq += 1;
    const [r] = await db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-T${String(resSeq).padStart(5, '0')}`,
        branchId,
        reservedAt: new Date(`${values.reservedDate}T${values.slotTime}+09:00`),
        pax: 2,
        guestName: `Guest ${resSeq}`,
        guestEmail: `guest${resSeq}@example.com`,
        guestPhone: `+1415555${String(resSeq).padStart(4, '0')}`,
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        ...values,
      })
      .returning();
    return r!;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    await db.insert(telegramChannels).values({ code: 'ALERT', chatId: '-100alert' });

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
        clock: new FixedClockAdapter(NOW),
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram,
        payment: new FakePaymentAdapter(),
      },
      logger: false,
    });

    const admin = await makeUser('ADMIN', 'APPROVED');
    adminId = admin.id;
    adminCookie = admin.cookie;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  describe('POST /admin/branches', () => {
    it('creates a hidden branch with 7-day hours and 10-minute slots; rejects duplicates and non-ADMIN', async () => {
      const b = await createBranch('mapo');
      expect(b.bookingMode).toBe('HIDDEN');
      expect(b.operatingHours).toHaveLength(7);

      const slots = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/slots/defaults?branchId=${b.id}`,
        headers: { cookie: adminCookie },
      });
      const data = slots.json().data as Array<{ slotTime: string; capacity: number }>;
      expect(data).toHaveLength(58); // 11:30..21:00 every 10 minutes
      expect(data[0]).toEqual({ slotTime: '11:30', capacity: 1 });
      expect(data.at(-1)!.slotTime).toBe('21:00');
      expect((await lastLog(b.id)).action).toBe('BRANCH_CREATE');

      const dup = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/branches',
        headers: mutate(adminCookie),
        payload: { slug: 'mapo', nameI18n: { en: 'Mapo', ko: '마포' } },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.details.reason).toBe('SLUG_ALREADY_EXISTS');

      const manager = await makeUser('MANAGER', 'APPROVED', [b.id]);
      const forbidden = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/branches',
        headers: mutate(manager.cookie),
        payload: { slug: 'other', nameI18n: { en: 'O', ko: 'O' } },
      });
      expect(forbidden.statusCode).toBe(403);

      const badSlug = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/branches',
        headers: mutate(adminCookie),
        payload: { slug: 'Bad Slug', nameI18n: { en: 'O', ko: 'O' } },
      });
      expect(badSlug.statusCode).toBe(400);
    });
  });

  describe('PUT /admin/branches/order', () => {
    const listOrder = async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: adminCookie } });
      return (res.json().data as Array<{ id: string; displayOrder: number }>).map((b) => [b.id, b.displayOrder] as const);
    };
    const putOrder = (cookie: string, branchIds: string[]) =>
      app.inject({ method: 'PUT', url: '/api/v1/admin/branches/order', headers: mutate(cookie), payload: { branchIds } });

    it('renumbers every branch 1..n in the given order, puts a new branch last, and rejects partial lists and non-ADMIN', async () => {
      const ids = (await listOrder()).map(([id]) => id);
      const reversed = [...ids].reverse();
      const listRes = await app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: adminCookie } });
      const slugs = new Map((listRes.json().data as Array<{ id: string; slug: string }>).map((b) => [b.id, b.slug]));
      const res = await putOrder(adminCookie, reversed);
      expect(res.statusCode).toBe(200);
      expect(await listOrder()).toEqual(reversed.map((id, i) => [id, i + 1]));
      const [log] = await db.select().from(activityLogs).where(eq(activityLogs.action, 'BRANCH_REORDER'));
      expect(log!.changesJson).toEqual({
        branchOrder: { before: ids.map((id) => slugs.get(id)), after: reversed.map((id) => slugs.get(id)) },
      });

      const added = await createBranch('order-last');
      expect((await listOrder()).at(-1)).toEqual([added.id, reversed.length + 1]);

      const stale = await putOrder(adminCookie, reversed); // misses the branch just added
      expect(stale.statusCode).toBe(400);
      expect(stale.json().error.details.reason).toBe('BRANCH_LIST_MISMATCH');
      const dup = await putOrder(adminCookie, [...reversed, reversed[0]!]);
      expect(dup.statusCode).toBe(400);

      const manager = await makeUser('MANAGER', 'APPROVED', [added.id]);
      expect((await putOrder(manager.cookie, [...reversed, added.id])).statusCode).toBe(403);
    });
  });

  describe('user management (security policy 1.2-1.3)', () => {
    it('pre-registers an APPROVED user, rejects duplicate email and non-ADMIN callers', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/users',
        headers: mutate(adminCookie),
        payload: { email: 'New.Staff@Wangbijib.com', name: 'New Staff', role: 'VIEWER', branchIds: [] },
      });
      expect(res.statusCode).toBe(201);
      const created = res.json().data;
      expect(created).toMatchObject({ email: 'new.staff@wangbijib.com', approvalStatus: 'APPROVED', approvedBy: adminId });
      const log = await lastLog(created.id);
      expect(log.action).toBe('USER_CREATE');
      expect(log.ip).toBeTruthy();

      const dup = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/users',
        headers: mutate(adminCookie),
        payload: { email: 'new.staff@wangbijib.com', name: 'Dup', role: 'VIEWER' },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.details.reason).toBe('EMAIL_ALREADY_REGISTERED');

      const viewer = await makeUser('VIEWER', 'APPROVED');
      const forbidden = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/users',
        headers: mutate(viewer.cookie),
        payload: { email: 'x@wangbijib.com', name: 'X', role: 'VIEWER' },
      });
      expect(forbidden.statusCode).toBe(403);
    });

    it('runs reject → reopen → approve with validation, state checks and audit actions', async () => {
      const b = await createBranch('hongdae');
      const pending = await makeUser('VIEWER', 'PENDING');

      const shortReason = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/reject`,
        headers: mutate(adminCookie),
        payload: { reason: 'no' },
      });
      expect(shortReason.statusCode).toBe(400);

      const rejected = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/reject`,
        headers: mutate(adminCookie),
        payload: { reason: '사내 인사 정보에 없음' },
      });
      expect(rejected.statusCode).toBe(200);
      expect(rejected.json().data).toMatchObject({ approvalStatus: 'REJECTED', rejectedReason: '사내 인사 정보에 없음' });
      expect(rejected.json().data.rejectedAt).toBeTruthy();
      expect((await lastLog(pending.id)).action).toBe('USER_REJECT');
      // 시스템알림 (ALERT): rejection with reason and actor.
      const rejectAlert = telegram.sent.at(-1)!;
      expect(rejectAlert).toMatchObject({ chatId: '-100alert', parseMode: 'HTML' });
      expect(rejectAlert.text).toContain('[어드민] 가입 신청 - 거절');
      expect(rejectAlert.text).toContain('사유: 사내 인사 정보에 없음');
      expect(rejectAlert.text).toContain('처리자: ');

      const again = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/reject`,
        headers: mutate(adminCookie),
        payload: { reason: '다시 거절 시도' },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.details.reason).toBe('INVALID_ACCOUNT_STATE');

      const listRejected = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/users?approvalStatus=REJECTED',
        headers: { cookie: adminCookie },
      });
      expect(listRejected.json().data.map((u: { id: string }) => u.id)).toContain(pending.id);
      expect(listRejected.json().data.every((u: { approvalStatus: string }) => u.approvalStatus === 'REJECTED')).toBe(true);

      const directNoReason = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/approve`,
        headers: mutate(adminCookie),
        payload: { role: 'MANAGER', branchIds: [b.id] },
      });
      expect(directNoReason.statusCode).toBe(400);

      const reopenNoReason = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/reopen`,
        headers: mutate(adminCookie),
        payload: {},
      });
      expect(reopenNoReason.statusCode).toBe(400);

      const reopened = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/reopen`,
        headers: mutate(adminCookie),
        payload: { reason: '신규 입사자로 확인' },
      });
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().data).toMatchObject({ approvalStatus: 'PENDING', rejectedReason: null, rejectedAt: null });
      expect((await lastLog(pending.id)).action).toBe('USER_REOPEN');

      const approved = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/approve`,
        headers: mutate(adminCookie),
        payload: { role: 'MANAGER', branchIds: [b.id] },
      });
      expect(approved.statusCode).toBe(200);
      expect(approved.json().data).toMatchObject({ approvalStatus: 'APPROVED', role: 'MANAGER', branchIds: [b.id], approvedBy: adminId });
      const log = await lastLog(pending.id);
      expect(log.action).toBe('USER_APPROVE');
      expect(log.changesJson).toMatchObject({ approvalStatus: { before: 'PENDING', after: 'APPROVED' } });
      const approveAlert = telegram.sent.at(-1)!;
      expect(approveAlert.chatId).toBe('-100alert');
      expect(approveAlert.text).toContain('[어드민] 가입 신청 - 승인');
      expect(approveAlert.text).toContain('역할: MANAGER');
      expect(approveAlert.text).toContain('지점: 왕비집 hongdae점');

      const approveApproved = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${pending.id}/approve`,
        headers: mutate(adminCookie),
        payload: { role: 'MANAGER', branchIds: [b.id] },
      });
      expect(approveApproved.statusCode).toBe(409);

      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/users/00000000-0000-4000-8000-000000000000/reject',
        headers: mutate(adminCookie),
        payload: { reason: '없는 사용자 거절' },
      });
      expect(missing.statusCode).toBe(404);
    });

    it('approves a REJECTED user directly when a reason is given (allBranches grants every branch)', async () => {
      const u = await makeUser('VIEWER', 'REJECTED');
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${u.id}/approve`,
        headers: mutate(adminCookie),
        payload: { role: 'MANAGER', allBranches: true, reason: '본사 확인 후 직접 승인' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ approvalStatus: 'APPROVED', role: 'MANAGER' });
      const all = await app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: adminCookie } });
      expect(res.json().data.branchIds.sort()).toEqual(all.json().data.map((b: { id: string }) => b.id).sort());
    });

    it('approve defaults role to VIEWER and validates branch access', async () => {
      const b = await createBranch('approve-default');
      const u = await makeUser('VIEWER', 'PENDING');
      const approve = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: `/api/v1/admin/users/${u.id}/approve`,
          headers: mutate(adminCookie),
          payload,
        });

      const noBranches = await approve({ role: 'MANAGER' });
      expect(noBranches.statusCode).toBe(400);
      const noBranchesDefaultRole = await approve({});
      expect(noBranchesDefaultRole.statusCode).toBe(400);

      const unknown = await approve({ branchIds: ['00000000-0000-4000-8000-000000000000'] });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error.details.unknownBranchIds).toEqual(['00000000-0000-4000-8000-000000000000']);
      const [stillPending] = await db.select().from(adminUsers).where(eq(adminUsers.id, u.id));
      expect(stillPending!.approvalStatus).toBe('PENDING');

      const ok = await approve({ branchIds: [b.id] });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data).toMatchObject({ approvalStatus: 'APPROVED', role: 'VIEWER', branchIds: [b.id] });

      // ADMIN approval needs no explicit branches.
      const a = await makeUser('VIEWER', 'PENDING');
      const adminApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${a.id}/approve`,
        headers: mutate(adminCookie),
        payload: { role: 'ADMIN' },
      });
      expect(adminApprove.statusCode).toBe(200);
      expect(adminApprove.json().data.role).toBe('ADMIN');
      // restore single-ADMIN state for later tests
      await db.update(adminUsers).set({ approvalStatus: 'DISABLED' }).where(eq(adminUsers.id, a.id));
    });

    it('PATCH edits role + branch access after approval with before→after audit and validation', async () => {
      const b1 = await createBranch('edit-a');
      const b2 = await createBranch('edit-b');
      const u = await makeUser('VIEWER', 'APPROVED', [b1.id]);

      const unknown = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${u.id}`,
        headers: mutate(adminCookie),
        payload: { branchIds: [b1.id, '00000000-0000-4000-8000-000000000001'] },
      });
      expect(unknown.statusCode).toBe(400);
      expect(await activeSessions(u.id)).toHaveLength(1);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${u.id}`,
        headers: mutate(adminCookie),
        payload: { role: 'MANAGER', branchIds: [b2.id] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ role: 'MANAGER', branchIds: [b2.id] });
      expect(await activeSessions(u.id)).toHaveLength(0);
      const log = await lastLog(u.id);
      expect(log.action).toBe('USER_UPDATE');
      expect(log.changesJson).toEqual({
        role: { before: 'VIEWER', after: 'MANAGER' },
        branchIds: { before: [b1.id], after: [b2.id] },
      });

      const all = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${u.id}`,
        headers: mutate(adminCookie),
        payload: { allBranches: true },
      });
      expect(all.statusCode).toBe(200);
      expect(all.json().data.branchIds).toEqual(expect.arrayContaining([b1.id, b2.id]));
    });

    it('PATCH: role/branch changes revoke sessions; disable/reactivate; invalid transitions → 409', async () => {
      const b1 = await createBranch('sinchon');
      const b2 = await createBranch('itaewon');
      const m = await makeUser('MANAGER', 'APPROVED', [b1.id]);

      // No-op branch update keeps the session.
      const same = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m.id}`,
        headers: mutate(adminCookie),
        payload: { branchIds: [b1.id] },
      });
      expect(same.statusCode).toBe(200);
      expect(await activeSessions(m.id)).toHaveLength(1);

      const branchChange = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m.id}`,
        headers: mutate(adminCookie),
        payload: { branchIds: [b1.id, b2.id] },
      });
      expect(branchChange.statusCode).toBe(200);
      expect(branchChange.json().data.branchIds.sort()).toEqual([b1.id, b2.id].sort());
      expect(await activeSessions(m.id)).toHaveLength(0);
      const after = await app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: m.cookie } });
      expect(after.statusCode).toBe(401);

      const m2 = await makeUser('MANAGER', 'APPROVED', [b1.id]);
      const roleChange = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m2.id}`,
        headers: mutate(adminCookie),
        payload: { role: 'VIEWER' },
      });
      expect(roleChange.statusCode).toBe(200);
      expect(await activeSessions(m2.id)).toHaveLength(0);
      expect((await lastLog(m2.id)).action).toBe('USER_UPDATE');

      const m3 = await makeUser('VIEWER', 'APPROVED');
      const disable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m3.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'DISABLED' },
      });
      expect(disable.statusCode).toBe(200);
      expect(await activeSessions(m3.id)).toHaveLength(0);
      expect((await lastLog(m3.id)).action).toBe('USER_DISABLE');

      // PATCH only accepts APPROVED (reactivate) / DISABLED; other statuses fail validation.
      const toRejected = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m3.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'REJECTED' },
      });
      expect(toRejected.statusCode).toBe(400);

      const reactivate = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m3.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'APPROVED', reason: '복직' },
      });
      expect(reactivate.statusCode).toBe(200);
      expect(reactivate.json().data.approvalStatus).toBe('APPROVED');
      expect((await lastLog(m3.id)).action).toBe('USER_UPDATE');

      // Legacy compat removed: PATCH can no longer approve/reject a PENDING user (use /approve, /reject).
      const p = await makeUser('VIEWER', 'PENDING');
      const legacyReject = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${p.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'REJECTED' },
      });
      expect(legacyReject.statusCode).toBe(400);
      const legacyApprove = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${p.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'APPROVED' },
      });
      expect(legacyApprove.statusCode).toBe(409);
      const disableAgain = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m3.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'DISABLED' },
      });
      expect(disableAgain.statusCode).toBe(200);
      const noReason = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${m3.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'APPROVED' },
      });
      expect(noReason.statusCode).toBe(400);
      const pendingToDisabled = await makeUser('VIEWER', 'PENDING');
      const bad = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${pendingToDisabled.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'DISABLED' },
      });
      expect(bad.statusCode).toBe(409);
    });

    it('protects the last APPROVED ADMIN but allows disabling one of two', async () => {
      const second = await makeUser('ADMIN', 'APPROVED');
      const disableSecond = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${second.id}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'DISABLED' },
      });
      expect(disableSecond.statusCode).toBe(200);

      const disableLast = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${adminId}`,
        headers: mutate(adminCookie),
        payload: { approvalStatus: 'DISABLED' },
      });
      expect(disableLast.statusCode).toBe(409);
      expect(disableLast.json().error.code).toBe('LAST_ADMIN_PROTECTED');

      const demoteSelf = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/users/${adminId}`,
        headers: mutate(adminCookie),
        payload: { role: 'VIEWER' },
      });
      expect(demoteSelf.statusCode).toBe(409);
      expect(demoteSelf.json().error.code).toBe('LAST_ADMIN_PROTECTED');
    });
  });

  describe('GET /admin/activity-logs filters', () => {
    it('filters by actorId, targetType, targetId, status, search and KST date range; returns ip/changesJson', async () => {
      const target = await makeUser('VIEWER', 'PENDING');
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/users/${target.id}/reject`,
        headers: mutate(adminCookie),
        payload: { reason: '검색용 고유 사유 zeta' },
      });
      await db.insert(activityLogs).values({
        actorType: 'SYSTEM',
        action: 'HOLIDAY_SYNC',
        targetType: 'HOLIDAY',
        targetId: '2026',
        status: 'FAILURE',
        createdAt: new Date('2025-01-10T03:00:00Z'),
      });

      const q = async (qs: string) => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/admin/activity-logs?${qs}`,
          headers: { cookie: adminCookie },
        });
        expect(res.statusCode).toBe(200);
        return res.json() as { data: Array<Record<string, unknown>>; meta: { total: number } };
      };

      const byTarget = await q(`targetType=ADMIN_USER&targetId=${target.id}`);
      expect(byTarget.data).toHaveLength(1);
      expect(byTarget.data[0]).toMatchObject({ action: 'USER_REJECT', actorId: adminId });
      expect(byTarget.data[0]!.ip).toBeTruthy();
      expect(byTarget.data[0]!.changesJson).toMatchObject({ approvalStatus: { before: 'PENDING', after: 'REJECTED' } });

      const byActor = await q(`actorId=${adminId}`);
      expect(byActor.data.every((r) => r.actorId === adminId)).toBe(true);

      expect((await q('search=zeta')).data.map((r) => r.targetId)).toEqual([target.id]);
      expect((await q('search=%25')).meta.total).toBe(0); // literal % is escaped, not a wildcard

      const failures = await q('status=FAILURE');
      expect(failures.data).toHaveLength(1);
      expect(failures.data[0]!.action).toBe('HOLIDAY_SYNC');

      // 2025-01-10T03:00Z is 2025-01-10 12:00 KST.
      expect((await q('dateFrom=2025-01-10&dateTo=2025-01-10')).meta.total).toBe(1);
      expect((await q('dateFrom=2025-01-11&dateTo=2025-01-31')).meta.total).toBe(0);
      expect((await q('dateTo=2025-01-09')).meta.total).toBe(0);

      const bad = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/activity-logs?actorId=not-a-uuid',
        headers: { cookie: adminCookie },
      });
      expect(bad.statusCode).toBe(400);

      const manager = await makeUser('MANAGER', 'APPROVED');
      const forbidden = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/activity-logs',
        headers: { cookie: manager.cookie },
      });
      expect(forbidden.statusCode).toBe(403);
    });
  });

  describe('GET /admin/slots/effective', () => {
    it('applies operating hours → override > default and counts active bookings', async () => {
      const b = await createBranch('effective');
      await db.insert(slotOverrides).values({
        branchId: b.id,
        overrideDate: '2026-12-10',
        slotTime: '18:00:00',
        capacity: 0,
        reason: '대관',
      });
      await insertReservation(b.id, { reservedDate: '2026-12-10', slotTime: '12:00:00' });
      await insertReservation(b.id, {
        reservedDate: '2026-12-10',
        slotTime: '12:00:00',
        status: 'PENDING_PAYMENT',
        pendingExpiresAt: new Date(NOW.getTime() + 600_000),
      });
      await insertReservation(b.id, { reservedDate: '2026-12-10', slotTime: '12:00:00', status: 'CANCELLED' });
      // Close Sundays.
      const hours = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        isClosed: dayOfWeek === 0,
        openTime: '11:30',
        closeTime: '21:00',
        breakStartTime: '15:00',
        breakEndTime: '17:00',
      }));
      const put = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/branches/${b.id}/operating-hours`,
        headers: mutate(adminCookie),
        payload: { hours },
      });
      expect(put.statusCode).toBe(200);
      expect((await lastLog(b.id)).action).toBe('BRANCH_OPERATING_HOURS_UPDATE');

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/slots/effective?branchId=${b.id}&dateFrom=2026-12-10&dateTo=2026-12-13`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      const days = res.json().data as Array<{
        date: string;
        slots: Array<{ slotTime: string; effectiveCapacity: number; bookedTeams: number; source: string; reason: string | null }>;
      }>;
      expect(days.map((d) => d.date)).toEqual(['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
      const thu = new Map(days[0]!.slots.map((s) => [s.slotTime, s]));
      expect(thu.get('12:00')).toMatchObject({ effectiveCapacity: 1, bookedTeams: 2, source: 'DEFAULT' });
      expect(thu.get('18:00')).toMatchObject({ effectiveCapacity: 0, source: 'OVERRIDE', reason: '대관' });
      expect(thu.get('15:30')).toMatchObject({ effectiveCapacity: 0, source: 'OPERATING_HOURS' });
      const sunday = days[3]!; // 2026-12-13 is a Sunday
      expect(sunday.slots.every((s) => s.source === 'OPERATING_HOURS' && s.effectiveCapacity === 0)).toBe(true);

      const tooLong = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/slots/effective?branchId=${b.id}&dateFrom=2026-12-01&dateTo=2027-01-31`,
        headers: { cookie: adminCookie },
      });
      expect(tooLong.statusCode).toBe(400);

      const outsider = await makeUser('VIEWER', 'APPROVED');
      const forbidden = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/slots/effective?branchId=${b.id}&dateFrom=2026-12-10&dateTo=2026-12-10`,
        headers: { cookie: outsider.cookie },
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json().error.code).toBe('FORBIDDEN_BRANCH');
    });
  });

  describe('GET /admin/calendar (view=month)', () => {
    it('returns every day per branch with effective slotCapacity (override, closed, holiday, empty day)', async () => {
      const b = await createBranch('calendar-cap');
      const hours = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        isClosed: dayOfWeek === 0,
        openTime: '11:30',
        closeTime: '21:00',
        breakStartTime: '15:00',
        breakEndTime: '17:00',
      }));
      const put = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/branches/${b.id}/operating-hours`,
        headers: mutate(adminCookie),
        payload: { hours },
      });
      expect(put.statusCode).toBe(200);
      // Tue: one open slot overridden to 0 + one booking; Wed: holiday on Sunday (closed) hours; Sun: closed.
      await db.insert(slotOverrides).values({ branchId: b.id, overrideDate: '2027-03-02', slotTime: '18:00:00', capacity: 0, reason: '대관' });
      await db.insert(publicHolidays).values({ holidayDate: '2027-03-03', name: 'Test holiday', source: 'MANUAL' });
      await insertReservation(b.id, { reservedDate: '2027-03-02', slotTime: '12:00:00' });

      const range = `branchId=${b.id}&dateFrom=2027-03-02&dateTo=2027-03-08`;
      const cal = await app.inject({ method: 'GET', url: `/api/v1/admin/calendar?view=month&${range}`, headers: { cookie: adminCookie } });
      expect(cal.statusCode).toBe(200);
      type Day = { date: string; totalReservations: number; byBranch: Array<{ branchId: string; bookedTeams: number; slotCapacity: number; hasSlotOverride: boolean }> };
      const days = cal.json().data.days as Day[];
      expect(days.map((d) => d.date)).toEqual(['2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05', '2027-03-06', '2027-03-07', '2027-03-08']);
      expect(days.every((d) => d.byBranch.length === 1 && d.byBranch[0]!.branchId === b.id)).toBe(true);
      const cap = new Map(days.map((d) => [d.date, d.byBranch[0]!]));

      const base = cap.get('2027-03-04')!; // Thursday, no reservations
      expect(base.slotCapacity).toBeGreaterThan(0);
      expect(base).toMatchObject({ bookedTeams: 0, hasSlotOverride: false });
      expect(cap.get('2027-03-02')).toMatchObject({ slotCapacity: base.slotCapacity - 1, bookedTeams: 1, hasSlotOverride: true });
      expect(cap.get('2027-03-03')!.slotCapacity).toBe(0); // holiday → Sunday hours (closed)
      expect(cap.get('2027-03-07')!.slotCapacity).toBe(0); // closed Sunday

      // Same numbers as GET /admin/slots/effective.
      const eff = await app.inject({ method: 'GET', url: `/api/v1/admin/slots/effective?${range}`, headers: { cookie: adminCookie } });
      for (const d of eff.json().data as Array<{ date: string; slots: Array<{ effectiveCapacity: number }> }>) {
        expect(cap.get(d.date)!.slotCapacity).toBe(d.slots.reduce((s, x) => s + x.effectiveCapacity, 0));
      }
    });
  });

  describe('GET /admin/analytics/overview', () => {
    it('computes rates, net deposits, groupBy trend and enforces range/branch scope', async () => {
      const b = await createBranch('analytics');
      const other = await createBranch('analytics-other');

      await insertReservation(b.id, { reservedDate: '2026-12-01', slotTime: '18:00:00', guestCountryCode: 'US' });
      const noShow = await insertReservation(b.id, {
        reservedDate: '2026-12-01',
        slotTime: '19:00:00',
        status: 'NO_SHOW',
        guestCountryCode: 'JP',
        pax: 10,
      });
      const cancelled = await insertReservation(b.id, {
        reservedDate: '2026-12-02',
        slotTime: '18:00:00',
        status: 'CANCELLED',
        guestCountryCode: 'US',
      });
      // Excluded from every count.
      await insertReservation(b.id, {
        reservedDate: '2026-12-02',
        slotTime: '19:00:00',
        status: 'PENDING_PAYMENT',
        pendingExpiresAt: new Date(NOW.getTime() + 600_000),
      });
      await insertReservation(b.id, { reservedDate: '2026-12-02', slotTime: '20:00:00', status: 'EXPIRED' });
      await insertReservation(b.id, {
        reservedDate: '2026-12-02',
        slotTime: '20:30:00',
        status: 'CANCELLED',
        cancelReason: 'BRANCH_TRANSFER',
      });
      // Future confirmed reservation: counts as booked but not in the no-show denominator.
      await insertReservation(b.id, { reservedDate: '2026-12-06', slotTime: '18:00:00', guestCountryCode: 'UNKNOWN' });

      await db.insert(reservationPayments).values([
        {
          reservationId: noShow.id,
          authorizedAmount: '100',
          capturedAmount: '100',
          providerFee: '4',
          netAmount: '96',
          status: 'CAPTURED',
        },
        {
          reservationId: cancelled.id,
          authorizedAmount: '50',
          capturedAmount: '50',
          providerFee: '4',
          netAmount: '46',
          refundedAmount: '50',
          status: 'REFUNDED',
        },
        // Fee not known yet: captured counts, net does not.
        {
          reservationId: noShow.id,
          provider: 'stripe',
          authorizedAmount: '70',
          capturedAmount: '70',
          status: 'CAPTURED',
        },
        {
          reservationId: cancelled.id,
          provider: 'legacy_squarespace',
          authorizedAmount: '30',
          capturedAmount: '30',
          netAmount: '30',
          status: 'CAPTURED',
        },
        {
          reservationId: cancelled.id,
          authorizedAmount: '40',
          capturedAmount: '40',
          status: 'CAPTURE_DECLINED',
        },
      ]);

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?branchIds=${b.id}&dateFrom=2026-12-01&dateTo=2026-12-07&groupBy=week`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode).toBe(200);
      const d = res.json().data;
      expect(d.period).toEqual({ dateFrom: '2026-12-01', dateTo: '2026-12-07', groupBy: 'week' });
      expect(d.summary).toMatchObject({
        totalReservations: 4,
        confirmedCount: 2,
        noShowCount: 1,
        cancelledCount: 1,
        bookedTeams: 3,
        noShowRate: 0.5,
        cancelRate: 0.25,
        depositCapturedUsd: 170,
        depositNetSettlementUsd: 92, // 96 + (46 - 50)
      });
      expect(d.byBranch).toHaveLength(1);
      expect(d.byBranch[0]).toMatchObject({ branchId: b.id, bookedTeams: 3 });
      // Slot capacity changes over time, so no booking rate (2026.12.06).
      expect(d.summary).not.toHaveProperty('bookingRate');
      expect(d.byBranch[0]).not.toHaveProperty('slotCapacity');
      expect(d.byBranch[0]).not.toHaveProperty('count');
      expect(d.byCountry[0]).toMatchObject({
        countryCode: 'US',
        reservations: 2,
        share: 0.5,
        cancelledCount: 1,
        visitedCount: 1,
        cancelRate: 0.5,
        visitedRate: 0.5,
      });
      // Upcoming confirmed: neither cancelled nor visited yet.
      expect(d.byCountry.find((c: { countryCode: string }) => c.countryCode === 'UNKNOWN')).toMatchObject({
        reservations: 1,
        cancelRate: 0,
        visitedRate: 0,
      });
      // 2026-12-01 is a Tuesday → ISO week starts Monday 2026-11-30; 12-07 starts the next week.
      expect(d.trend.map((t: { bucket: string }) => t.bucket)).toEqual(['2026-11-30', '2026-12-07']);
      expect(d.bySlotTime.find((s: { slotTime: string }) => s.slotTime === '18:00')).toEqual({ slotTime: '18:00', bookedTeams: 2 });

      const month = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?branchId=${b.id}&dateFrom=2026-12-01&dateTo=2026-12-31&groupBy=month`,
        headers: { cookie: adminCookie },
      });
      expect(month.json().data.trend.map((t: { bucket: string }) => t.bucket)).toEqual(['2026-12']);

      // The pre-8.5 alias /admin/analytics was removed.
      const alias = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics?branchIds=${b.id}&dateFrom=2026-12-01&dateTo=2026-12-07`,
        headers: { cookie: adminCookie },
      });
      expect(alias.statusCode).toBe(404);

      const tooLong = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/analytics/overview?dateFrom=2026-01-01&dateTo=2027-01-02',
        headers: { cookie: adminCookie },
      });
      expect(tooLong.statusCode).toBe(400);
      const inverted = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/analytics/overview?dateFrom=2026-12-10&dateTo=2026-12-01',
        headers: { cookie: adminCookie },
      });
      expect(inverted.statusCode).toBe(400);

      const empty = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?branchId=${other.id}&dateFrom=2026-12-01&dateTo=2026-12-01`,
        headers: { cookie: adminCookie },
      });
      expect(empty.json().data.summary).toMatchObject({ totalReservations: 0, noShowRate: null, cancelRate: null });

      // VIEWER has no analytics since api 1.10.0; a branch-scoped MANAGER sees only their branch.
      const viewer = await makeUser('VIEWER', 'APPROVED', [other.id]);
      const noViewer = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-07',
        headers: { cookie: viewer.cookie },
      });
      expect(noViewer.statusCode).toBe(403);
      const manager = await makeUser('MANAGER', 'APPROVED', [other.id]);
      const scoped = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-07',
        headers: { cookie: manager.cookie },
      });
      expect(scoped.statusCode).toBe(200);
      expect(scoped.json().data.byBranch.map((x: { branchId: string }) => x.branchId)).toEqual([other.id]);

      const forbidden = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?branchIds=${b.id}&dateFrom=2026-12-01&dateTo=2026-12-07`,
        headers: { cookie: manager.cookie },
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json().error.code).toBe('FORBIDDEN_BRANCH');
    });
  });

  describe('GET /admin/emails/bounced', () => {
    it('lists unresolved bounces with typo suggestion and corrected ones with resolved=true', async () => {
      const b = await createBranch('bounce');
      const bounced = await insertReservation(b.id, {
        reservedDate: '2026-12-20',
        slotTime: '18:00:00',
        guestEmail: 'jane@gmial.com',
      });
      const corrected = await insertReservation(b.id, {
        reservedDate: '2026-12-21',
        slotTime: '18:00:00',
        guestEmail: 'john@gmail.com',
      });
      const fine = await insertReservation(b.id, { reservedDate: '2026-12-22', slotTime: '18:00:00' });
      await db.insert(emailLogs).values([
        { reservationId: bounced.id, recipientEmail: 'jane@gmial.com', subject: 's', status: 'BOUNCED', errorMessage: 'hard_bounce', bouncedAt: NOW },
        { reservationId: corrected.id, recipientEmail: 'john@gmial.com', subject: 's', status: 'BOUNCED', bouncedAt: NOW },
        { reservationId: corrected.id, recipientEmail: 'john@gmail.com', subject: 's', status: 'DELIVERED' },
        { reservationId: fine.id, recipientEmail: fine.guestEmail, subject: 's', status: 'DELIVERED' },
      ]);

      const open = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/emails/bounced?branchId=${b.id}`,
        headers: { cookie: adminCookie },
      });
      expect(open.statusCode).toBe(200);
      expect(open.json().data).toHaveLength(1);
      expect(open.json().data[0]).toMatchObject({
        reservationId: bounced.id,
        emailBounceStatus: 'BOUNCED',
        errorMessage: 'hard_bounce',
        suggestedEmail: 'jane@gmail.com',
      });

      const resolved = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/emails/bounced?branchIds=${b.id}&resolved=true`,
        headers: { cookie: adminCookie },
      });
      expect(resolved.json().data).toHaveLength(1);
      expect(resolved.json().data[0]).toMatchObject({
        reservationId: corrected.id,
        emailBounceStatus: 'CORRECTED',
        failedRecipientEmail: 'john@gmial.com',
        suggestedEmail: null,
      });

      const outsider = await makeUser('VIEWER', 'APPROVED');
      const forbidden = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/emails/bounced?branchId=${b.id}`,
        headers: { cookie: outsider.cookie },
      });
      expect(forbidden.statusCode).toBe(403);
      const unauth = await app.inject({ method: 'GET', url: '/api/v1/admin/emails/bounced' });
      expect(unauth.statusCode).toBe(401);
    });
  });
});
