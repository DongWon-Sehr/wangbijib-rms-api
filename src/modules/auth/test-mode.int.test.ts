import { desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activityLogs, adminSessions, branches } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

// security-rbac-and-privacy-policy.md 2.4 test mode: a real super admin views the console as another role (per session).
let h: Harness;
let superId: string;
let adminId: string;
let branchA: string;
let branchB: string;

beforeAll(async () => {
  h = await startHarness();
  superId = await createAdmin(h, 'ADMIN', [], undefined, true);
  adminId = await createAdmin(h, 'ADMIN');
  const [a] = await h.db.select().from(branches).where(eq(branches.slug, 'myeongdong-central'));
  const [b] = await h.db.select().from(branches).where(eq(branches.slug, 'jongno'));
  branchA = a!.id;
  branchB = b!.id;
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const call = (cookie: string, method: 'GET' | 'PUT' | 'DELETE' | 'PATCH' | 'POST', url: string, payload?: object) =>
  h.app.inject({ method, url, headers: { cookie, origin: CONSOLE_ORIGIN }, ...(payload ? { payload } : {}) });
const enable = (cookie: string, role: string, branchIds: string[] = []) =>
  call(cookie, 'PUT', '/api/v1/admin/auth/test-mode', { role, branchIds });
const me = async (cookie: string) => (await call(cookie, 'GET', '/api/v1/admin/auth/me')).json().data;

describe('test mode (PUT/DELETE /api/v1/admin/auth/test-mode)', () => {
  it('a non-super admin cannot enable it', async () => {
    const res = await enable(await sessionCookie(h, adminId), 'VIEWER');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN_SUPER_ADMIN_ONLY');
  });

  it('as VIEWER: writes get 403, test mode can still be turned off', async () => {
    const cookie = await sessionCookie(h, superId);
    const on = await enable(cookie, 'VIEWER', [branchA]);
    expect(on.statusCode).toBe(200);
    expect(on.json().data).toMatchObject({
      role: 'VIEWER',
      isSuperAdmin: false,
      testRole: 'VIEWER',
      realRole: 'ADMIN',
      realIsSuperAdmin: true,
      branchIds: [branchA],
    });

    const write = await call(cookie, 'PATCH', `/api/v1/admin/branches/${branchA}`, { maxPax: 10 });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.code).toBe('FORBIDDEN');
    // Super-admin-only screens are closed too
    expect((await call(cookie, 'GET', '/api/v1/admin/users')).statusCode).toBe(403);

    const off = await call(cookie, 'DELETE', '/api/v1/admin/auth/test-mode');
    expect(off.statusCode).toBe(200);
    expect(off.json().data).toMatchObject({ role: 'ADMIN', isSuperAdmin: true, testRole: null });
    expect((await me(cookie)).testRole).toBeNull();
  });

  it('as MANAGER: scoped to the chosen branches; audit stays on the real admin', async () => {
    const cookie = await sessionCookie(h, superId);
    expect((await enable(cookie, 'MANAGER', [branchA])).statusCode).toBe(200);

    expect((await call(cookie, 'PATCH', `/api/v1/admin/branches/${branchB}`, { maxPax: 10 })).json().error.code).toBe(
      'FORBIDDEN_BRANCH',
    );
    const okWrite = await call(cookie, 'PATCH', `/api/v1/admin/branches/${branchA}`, { maxPax: 11 });
    expect(okWrite.statusCode).toBe(200);

    const [log] = await h.db
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.targetId, branchA))
      .orderBy(desc(activityLogs.createdAt))
      .limit(1);
    expect(log?.actorId).toBe(superId);
    const [toggle] = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'AUTH_TEST_MODE')).limit(1);
    expect(toggle?.actorId).toBe(superId);

    // Unknown branch → 400
    expect((await enable(cookie, 'MANAGER', ['00000000-0000-4000-8000-000000000000'])).statusCode).toBe(400);
  });

  it('only lives in this session: another session and logout end it', async () => {
    const cookie = await sessionCookie(h, superId);
    expect((await enable(cookie, 'VIEWER', [branchA])).statusCode).toBe(200);
    expect((await me(await sessionCookie(h, superId))).testRole).toBeNull();

    expect((await call(cookie, 'POST', '/api/v1/admin/auth/logout')).statusCode).toBe(200);
    expect((await call(cookie, 'GET', '/api/v1/admin/auth/me')).statusCode).toBe(401);
  });

  it('is ignored once the account is no longer a super admin (never exceeds the real role)', async () => {
    const cookie = await sessionCookie(h, adminId);
    // Simulate a stale test mode on a non-super session (e.g. super admin flag revoked meanwhile)
    await h.db.update(adminSessions).set({ testRole: 'SUPER_ADMIN' }).where(eq(adminSessions.userId, adminId));
    expect(await me(cookie)).toMatchObject({ isSuperAdmin: false, testRole: null });
  });
});
