import { createHash, randomBytes } from 'node:crypto';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  adminSessions,
  adminUsers,
  branches,
  userBranchPermissions,
  userOauthAccounts,
  type AdminRole,
  type ApprovalStatus,
  type OAuthProvider,
  type TestRole,
} from '../../infra/db/schema/index.js';

export const SESSION_SLIDING_DAYS = 7;
export const SESSION_ABSOLUTE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AdminPrincipal {
  sessionId: string;
  id: string;
  email: string | null;
  name: string;
  role: AdminRole;
  /** admin_users.is_super_admin (always ADMIN). Optional so hand-built principals default to false. */
  isSuperAdmin?: boolean;
  approvalStatus: ApprovalStatus;
  providers: OAuthProvider[];
  branchIds: string[];
  /** Test mode role of this session (only ever set for a real ADMIN); role/isSuperAdmin/branchIds above are already the test ones. */
  testRole?: TestRole | null;
  /** The account's real super admin status, ignoring test mode. Optional so hand-built principals fall back to isSuperAdmin. */
  realIsSuperAdmin?: boolean;
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export async function createAdminSession(
  db: Db,
  params: { userId: string; ip?: string | null; userAgent?: string | null; now: Date },
): Promise<{ rawToken: string; sessionId: string; maxAgeSec: number }> {
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(params.now.getTime() + SESSION_SLIDING_DAYS * DAY_MS);
  const absoluteExpiresAt = new Date(params.now.getTime() + SESSION_ABSOLUTE_DAYS * DAY_MS);

  const [row] = await db
    .insert(adminSessions)
    .values({
      userId: params.userId,
      tokenHash,
      ip: params.ip ?? null,
      userAgent: params.userAgent ?? null,
      expiresAt,
      absoluteExpiresAt,
    })
    .returning({ id: adminSessions.id });

  return {
    rawToken,
    sessionId: row!.id,
    // Cookie lives until the absolute expiry; the server-side sliding expires_at is the real control
    // (the cookie is not re-issued on sliding renewal, so a 7-day Max-Age would log active users out).
    maxAgeSec: SESSION_ABSOLUTE_DAYS * 24 * 60 * 60,
  };
}

export async function loadAdminPrincipalBySessionToken(
  db: Db,
  rawToken: string,
  now: Date,
): Promise<AdminPrincipal | null> {
  const tokenHash = hashSessionToken(rawToken);
  const rows = await db
    .select({
      sessionId: adminSessions.id,
      expiresAt: adminSessions.expiresAt,
      absoluteExpiresAt: adminSessions.absoluteExpiresAt,
      userId: adminUsers.id,
      email: adminUsers.email,
      name: adminUsers.name,
      role: adminUsers.role,
      isSuperAdmin: adminUsers.isSuperAdmin,
      approvalStatus: adminUsers.approvalStatus,
      testRole: adminSessions.testRole,
      testBranchIds: adminSessions.testBranchIds,
    })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
    .where(
      and(
        eq(adminSessions.tokenHash, tokenHash),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now),
        gt(adminSessions.absoluteExpiresAt, now),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row || row.approvalStatus !== 'APPROVED') return null;

  // Sliding renewal when more than 1 day has elapsed since last extension (capped at absoluteExpiresAt).
  const targetExpiry = new Date(
    Math.min(now.getTime() + SESSION_SLIDING_DAYS * DAY_MS, row.absoluteExpiresAt.getTime()),
  );
  if (targetExpiry.getTime() - row.expiresAt.getTime() > DAY_MS) {
    await db
      .update(adminSessions)
      .set({ expiresAt: targetExpiry })
      .where(eq(adminSessions.id, row.sessionId));
  }

  // Test mode: honoured only while the account is still a real ADMIN (SUPER_ADMIN only for a real super admin), so it never exceeds the real role.
  const realIsSuperAdmin = row.isSuperAdmin && row.role === 'ADMIN';
  const testRole =
    row.testRole && row.role === 'ADMIN' && (row.testRole !== 'SUPER_ADMIN' || realIsSuperAdmin) ? row.testRole : null;
  const role: AdminRole = testRole === 'SUPER_ADMIN' ? 'ADMIN' : (testRole ?? row.role);

  const [oauthRows, branchIds] = await Promise.all([
    db
      .select({ provider: userOauthAccounts.provider })
      .from(userOauthAccounts)
      .where(eq(userOauthAccounts.userId, row.userId))
      .orderBy(asc(userOauthAccounts.provider)),
    testRole && role !== 'ADMIN'
      ? Promise.resolve(row.testBranchIds ?? [])
      : loadBranchIds(db, row.userId, role),
  ]);

  const providers = Array.from(new Set(oauthRows.map((o) => o.provider)));

  return {
    sessionId: row.sessionId,
    id: row.userId,
    email: row.email,
    name: row.name,
    role,
    isSuperAdmin: testRole ? testRole === 'SUPER_ADMIN' : row.isSuperAdmin,
    approvalStatus: row.approvalStatus,
    providers,
    branchIds,
    testRole,
    realIsSuperAdmin,
  };
}

export async function setSessionTestMode(
  db: Db,
  sessionId: string,
  test: { role: TestRole; branchIds: string[] } | null,
): Promise<void> {
  await db
    .update(adminSessions)
    .set({ testRole: test?.role ?? null, testBranchIds: test ? test.branchIds : null })
    .where(eq(adminSessions.id, sessionId));
}

// ADMIN sees every branch; others only the branches granted to them.
export function loadBranchIds(db: Db, userId: string, role: AdminRole): Promise<string[]> {
  return role === 'ADMIN'
    ? db
        .select({ id: branches.id })
        .from(branches)
        .orderBy(asc(branches.displayOrder), asc(branches.slug))
        .then((list) => list.map((b) => b.id))
    : db
        .select({ branchId: userBranchPermissions.branchId })
        .from(userBranchPermissions)
        .where(eq(userBranchPermissions.userId, userId))
        .then((list) => list.map((b) => b.branchId));
}

// SSE streams re-check their session: revoked/expired session or non-APPROVED account → close.
export async function isAdminSessionActive(db: Db, sessionId: string, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: adminSessions.id })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
    .where(
      and(
        eq(adminSessions.id, sessionId),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now),
        gt(adminSessions.absoluteExpiresAt, now),
        eq(adminUsers.approvalStatus, 'APPROVED'),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function revokeAdminSession(db: Db, sessionId: string, now: Date): Promise<void> {
  await db
    .update(adminSessions)
    .set({ revokedAt: now })
    .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.revokedAt)));
}

export async function revokeAllUserSessions(db: Db, userId: string, now: Date): Promise<void> {
  await db
    .update(adminSessions)
    .set({ revokedAt: now })
    .where(and(eq(adminSessions.userId, userId), isNull(adminSessions.revokedAt)));
}
