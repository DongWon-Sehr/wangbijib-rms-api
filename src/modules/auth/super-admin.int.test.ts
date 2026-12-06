import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUsers } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

// security-rbac-and-privacy-policy.md 2.4 super admin flag rules.
let h: Harness;
let superId: string;
let adminId: string;
let managerId: string;

beforeAll(async () => {
  h = await startHarness();
  superId = await createAdmin(h, 'ADMIN', [], undefined, true);
  adminId = await createAdmin(h, 'ADMIN');
  managerId = await createAdmin(h, 'MANAGER');
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const patchUser = async (actorId: string, targetId: string, payload: Record<string, unknown>) =>
  h.app.inject({
    method: 'PATCH',
    url: `/api/v1/admin/users/${targetId}`,
    headers: { cookie: await sessionCookie(h, actorId), origin: CONSOLE_ORIGIN },
    payload,
  });
const flag = async (id: string) =>
  (await h.db.select({ s: adminUsers.isSuperAdmin }).from(adminUsers).where(eq(adminUsers.id, id)))[0]!.s;

describe('super admin flag (PATCH /api/v1/admin/users/:id)', () => {
  it('only a super admin grants/revokes it, only on ADMIN, never the last one', async () => {
    // A plain ADMIN can neither grant nor touch a super admin
    expect((await patchUser(adminId, adminId, { isSuperAdmin: true })).json().error.code).toBe('FORBIDDEN_SUPER_ADMIN_ONLY');
    expect((await patchUser(adminId, superId, { role: 'MANAGER', allBranches: true })).statusCode).toBe(403);

    // Super admin cannot flag a MANAGER
    expect((await patchUser(superId, managerId, { isSuperAdmin: true })).statusCode).toBe(400);

    // Last super admin cannot drop itself
    const last = await patchUser(superId, superId, { isSuperAdmin: false });
    expect(last.json().error.code).toBe('LAST_SUPER_ADMIN_PROTECTED');

    const granted = await patchUser(superId, adminId, { isSuperAdmin: true });
    expect(granted.statusCode).toBe(200);
    expect(granted.json().data.isSuperAdmin).toBe(true);
    const me = await h.app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/me',
      headers: { cookie: await sessionCookie(h, adminId) },
    });
    expect(me.json().data.isSuperAdmin).toBe(true);

    // Demoting to MANAGER clears the flag
    expect((await patchUser(superId, adminId, { role: 'MANAGER', allBranches: true })).statusCode).toBe(200);
    expect(await flag(adminId)).toBe(false);
  });
});
