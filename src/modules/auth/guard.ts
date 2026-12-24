import type { FastifyRequest } from 'fastify';
import type { Db } from '../../infra/db/client.js';
import type { AdminRole } from '../../infra/db/schema/admin.js';
import { parseCookies } from '../../infra/http/cookies.js';
import { assertCsrfOrigin } from '../../infra/http/csrf.js';
import { ForbiddenError, UnauthorizedError } from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { loadAdminPrincipalBySessionToken, type AdminPrincipal } from './session.js';

const ROLE_RANK: Record<AdminRole, number> = {
  VIEWER: 1,
  MANAGER: 2,
  ADMIN: 3,
};

export function hasRole(actual: AdminRole, minRole: AdminRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[minRole];
}

export interface AdminAuthConfig {
  db: Db;
  clock: ClockPort;
  sessionCookieName: string;
  consoleOrigin: string;
}

export async function authenticateAdminRequest(
  req: FastifyRequest,
  cfg: AdminAuthConfig,
  minRole: AdminRole = 'VIEWER',
): Promise<AdminPrincipal> {
  assertCsrfOrigin(req, cfg.consoleOrigin);

  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[cfg.sessionCookieName];
  if (!rawToken) {
    throw new UnauthorizedError('Authentication required.', 'UNAUTHORIZED');
  }

  const principal = await loadAdminPrincipalBySessionToken(cfg.db, rawToken, cfg.clock.now());
  if (!principal) {
    throw new UnauthorizedError('Invalid or expired session.', 'UNAUTHORIZED');
  }

  if (!hasRole(principal.role, minRole)) {
    throw new ForbiddenError('Insufficient permissions.', 'FORBIDDEN');
  }

  return principal;
}

// Super admin = admin_users.is_super_admin (DB check keeps it ADMIN-only; BOOTSTRAP_ADMIN_EMAIL is granted it at login/deploy).
export function isSuperAdmin(principal: Pick<AdminPrincipal, 'isSuperAdmin' | 'role'>): boolean {
  return principal.role === 'ADMIN' && principal.isSuperAdmin === true;
}

// The account's real super admin status, ignoring test mode.
export function isRealSuperAdmin(principal: Omit<AdminPrincipal, 'sessionId'>): boolean {
  return principal.realIsSuperAdmin ?? isSuperAdmin(principal);
}

// The account's real ADMIN status, ignoring test mode (test mode is only ever honoured for a real ADMIN).
export function isRealAdmin(principal: AdminPrincipal): boolean {
  return principal.testRole != null || principal.role === 'ADMIN';
}

export function assertSuperAdmin(principal: AdminPrincipal): void {
  if (!isSuperAdmin(principal)) {
    throw new ForbiddenError('Super admin only.', 'FORBIDDEN_SUPER_ADMIN_ONLY');
  }
}

export function assertBranchAccess(principal: AdminPrincipal, branchId: string): void {
  if (principal.role === 'ADMIN') return;
  if (!principal.branchIds.includes(branchId)) {
    throw new ForbiddenError('Access to this branch is forbidden.', 'FORBIDDEN_BRANCH');
  }
}
