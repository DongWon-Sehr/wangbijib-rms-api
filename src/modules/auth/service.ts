import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  adminUsers,
  branches,
  userBranchPermissions,
  userOauthAccounts,
  type OAuthProvider,
} from '../../infra/db/schema/index.js';
import { ForbiddenError, ValidationError } from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { OAuthPort } from '../../ports/oauth.port.js';
import type { TelegramNotifierPort } from '../../ports/telegram.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { sendSystemAlertTelegram } from '../notifications/outbox.js';
import { consoleUserApprovalLine, escapeHtml } from '../notifications/templates.js';
import { issueOAuthState, verifyOAuthState } from './oauth-state.js';
import { createAdminSession, type AdminPrincipal } from './session.js';

export interface AuthServiceDeps {
  db: Db;
  clock: ClockPort;
  oauth: OAuthPort;
  appSecret: string;
  bootstrapAdminEmail?: string;
  /** HQ/ALERT channel for the `[어드민]` pending-signup alert (backend-architecture.md 6.2). */
  telegram?: TelegramNotifierPort;
  /** Console origin for the alert's approval-page link (https only). */
  consoleOrigin?: string;
}

export function startOAuthFlow(
  deps: Pick<AuthServiceDeps, 'clock' | 'oauth' | 'appSecret'>,
  provider: OAuthProvider,
  redirectUri: string,
): { provider: OAuthProvider; state: string; authorizeUrl: string; maxAgeSec: number } {
  const allowedRedirectUri = deps.oauth.getAllowedRedirectUri(provider);
  if (!allowedRedirectUri || redirectUri !== allowedRedirectUri) {
    throw new ValidationError('Invalid redirectUri.', { field: 'redirectUri' }, 'INVALID_REDIRECT_URI');
  }

  const { state, maxAgeSec } = issueOAuthState(provider, deps.clock.now().getTime(), deps.appSecret);
  const authorizeUrl = deps.oauth.buildAuthorizeUrl(provider, redirectUri, state);
  return { provider, state, authorizeUrl, maxAgeSec };
}

export async function completeOAuthLogin(
  deps: AuthServiceDeps,
  params: {
    provider: OAuthProvider;
    code: string;
    redirectUri: string;
    state: string;
    cookieState?: string;
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<{ principal: AdminPrincipal; rawSessionToken: string; maxAgeSec: number }> {
  const allowedRedirectUri = deps.oauth.getAllowedRedirectUri(params.provider);
  if (!allowedRedirectUri || params.redirectUri !== allowedRedirectUri) {
    throw new ValidationError('Invalid redirectUri.', { field: 'redirectUri' }, 'INVALID_REDIRECT_URI');
  }

  const now = deps.clock.now();
  if (
    !params.cookieState ||
    params.cookieState !== params.state ||
    !verifyOAuthState(params.state, params.provider, now.getTime(), deps.appSecret)
  ) {
    throw new ValidationError('Invalid or expired OAuth state.', { field: 'state' }, 'INVALID_OAUTH_STATE');
  }

  const profile = await deps.oauth.exchangeCode(params.provider, params.code, params.redirectUri);
  const normalizedBootstrap = deps.bootstrapAdminEmail?.trim().toLowerCase();
  const isBootstrapAdmin = Boolean(
    normalizedBootstrap && profile.emailVerified && profile.email === normalizedBootstrap,
  );

  // Lookup or auto-create user inside a single transaction (reservation-api.md 5.1).
  let newPendingSignup = false;
  const user = await deps.db.transaction(async (tx) => {
    // BOOTSTRAP_ADMIN_EMAIL: PENDING → approved ADMIN, and an active account always holds super admin.
    // REJECTED/DISABLED stay as they are (an operator decision).
    const grantBootstrap = async (u: typeof adminUsers.$inferSelect) => {
      if (u.approvalStatus !== 'PENDING' && (u.approvalStatus !== 'APPROVED' || (u.role === 'ADMIN' && u.isSuperAdmin))) return u;
      const [promoted] = await tx
        .update(adminUsers)
        .set({
          role: 'ADMIN',
          isSuperAdmin: true,
          approvalStatus: 'APPROVED',
          approvedAt: u.approvedAt ?? now,
          updatedAt: now,
        })
        .where(eq(adminUsers.id, u.id))
        .returning();
      return promoted!;
    };
    const [existingLink] = await tx
      .select({ userId: userOauthAccounts.userId })
      .from(userOauthAccounts)
      .where(
        and(
          eq(userOauthAccounts.provider, profile.provider),
          eq(userOauthAccounts.providerUserId, profile.providerUserId),
        ),
      )
      .limit(1);

    if (existingLink) {
      const [found] = await tx
        .select()
        .from(adminUsers)
        .where(eq(adminUsers.id, existingLink.userId))
        .limit(1);
      if (found) return isBootstrapAdmin ? grantBootstrap(found) : found;
    }

    // Auto-link by email ONLY when provider confirmed email is verified (reservation-api.md 5.1.3).
    if (profile.emailVerified && profile.email) {
      const [byEmail] = await tx
        .select()
        .from(adminUsers)
        .where(eq(adminUsers.email, profile.email))
        .limit(1);

      if (byEmail) {
        await tx
          .insert(userOauthAccounts)
          .values({
            userId: byEmail.id,
            provider: profile.provider,
            providerUserId: profile.providerUserId,
            providerEmail: profile.email,
          })
          .onConflictDoNothing();
        return isBootstrapAdmin ? grantBootstrap(byEmail) : byEmail;
      }
    }

    const [created] = await tx
      .insert(adminUsers)
      .values({
        email: profile.emailVerified ? profile.email : null,
        name: profile.name,
        role: isBootstrapAdmin ? 'ADMIN' : 'VIEWER',
        isSuperAdmin: isBootstrapAdmin,
        approvalStatus: isBootstrapAdmin ? 'APPROVED' : 'PENDING',
        approvedAt: isBootstrapAdmin ? now : null,
      })
      .returning();

    const newUser = created!;
    await tx.insert(userOauthAccounts).values({
      userId: newUser.id,
      provider: profile.provider,
      providerUserId: profile.providerUserId,
      providerEmail: profile.email,
    });

    await writeActivityLog(tx, {
      actorType: isBootstrapAdmin ? 'SYSTEM' : 'ADMIN',
      actorId: newUser.id,
      actorEmail: newUser.email,
      actorName: newUser.name,
      ip: params.ip ?? null,
      action: isBootstrapAdmin ? 'USER_APPROVE' : 'USER_SIGNUP_PENDING',
      targetType: 'ADMIN_USER',
      targetId: newUser.id,
      targetSummary: `${newUser.name}${newUser.email ? ` (${newUser.email})` : ''}`,
      changes: {
        provider: profile.provider,
        role: newUser.role,
        approvalStatus: newUser.approvalStatus,
      },
    });

    newPendingSignup = newUser.approvalStatus === 'PENDING';
    return newUser;
  });

  if (newPendingSignup && deps.telegram) {
    await sendSystemAlertTelegram(
      { db: deps.db, telegram: deps.telegram, clock: deps.clock },
      'USER_SIGNUP_PENDING',
      `[어드민] 가입 신청 - 승인대기\n이름: ${escapeHtml(user.name)}\n이메일: ${escapeHtml(user.email ?? '(미확인)')}\n가입 경로: ${escapeHtml(profile.provider)}\n${consoleUserApprovalLine(deps.consoleOrigin)}`,
      'HTML',
    );
  }

  if (user.approvalStatus === 'PENDING') {
    throw new ForbiddenError('Account is pending administrator approval.', 'ACCOUNT_PENDING_APPROVAL');
  }
  if (user.approvalStatus === 'REJECTED') {
    throw new ForbiddenError('Account registration was rejected.', 'ACCOUNT_REJECTED');
  }
  if (user.approvalStatus === 'DISABLED') {
    throw new ForbiddenError('Account is disabled.', 'ACCOUNT_DISABLED');
  }

  const session = await createAdminSession(deps.db, {
    userId: user.id,
    ip: params.ip ?? null,
    userAgent: params.userAgent ?? null,
    now,
  });

  await writeActivityLog(deps.db, {
    actorType: 'ADMIN',
    actorId: user.id,
    actorEmail: user.email,
    actorName: user.name,
    ip: params.ip ?? null,
    action: 'AUTH_LOGIN',
    targetType: 'ADMIN_USER',
    targetId: user.id,
    targetSummary: `${user.name}${user.email ? ` (${user.email})` : ''}`,
    changes: { provider: params.provider },
  });

  const [oauthRows, branchIds] = await Promise.all([
    deps.db
      .select({ provider: userOauthAccounts.provider })
      .from(userOauthAccounts)
      .where(eq(userOauthAccounts.userId, user.id))
      .orderBy(asc(userOauthAccounts.provider)),
    user.role === 'ADMIN'
      ? deps.db
          .select({ id: branches.id })
          .from(branches)
          .orderBy(asc(branches.displayOrder), asc(branches.slug))
          .then((list) => list.map((b) => b.id))
      : deps.db
          .select({ branchId: userBranchPermissions.branchId })
          .from(userBranchPermissions)
          .where(eq(userBranchPermissions.userId, user.id))
          .then((list) => list.map((b) => b.branchId)),
  ]);

  return {
    principal: {
      sessionId: session.sessionId,
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      isSuperAdmin: user.isSuperAdmin,
      approvalStatus: user.approvalStatus,
      providers: Array.from(new Set(oauthRows.map((o) => o.provider))),
      branchIds,
    },
    rawSessionToken: session.rawToken,
    maxAgeSec: session.maxAgeSec,
  };
}
