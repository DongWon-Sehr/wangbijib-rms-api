import { eq, inArray } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import type { OAuthProvider } from '../../infra/db/schema/admin.js';
import { adminUsers, branches, userBranchPermissions } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import { parseCookies, serializeCookie } from '../../infra/http/cookies.js';
import { ForbiddenError, ValidationError } from '../../infra/http/errors.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { OAuthPort } from '../../ports/oauth.port.js';
import type { TelegramNotifierPort } from '../../ports/telegram.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { authenticateAdminRequest, isRealAdmin, isRealSuperAdmin, isSuperAdmin } from './guard.js';
import {
  adminMeResponseSchema,
  logoutResponseSchema,
  oauthCallbackBodySchema,
  oauthProviderParamsSchema,
  oauthStartQuerySchema,
  oauthStartResponseSchema,
  testModeBodySchema,
} from './schemas.js';
import { completeOAuthLogin, startOAuthFlow } from './service.js';
import {
  createAdminSession,
  loadAdminPrincipalBySessionToken,
  revokeAdminSession,
  setSessionTestMode,
  type AdminPrincipal,
} from './session.js';

export interface AdminAuthRoutesOptions {
  db?: Db;
  clock: ClockPort;
  oauth: OAuthPort;
  rateLimiter: RateLimiter;
  appSecret: string;
  appEnv: 'local' | 'dev' | 'prod';
  consoleOrigin: string;
  cookieDomain: string;
  sessionCookieName: string;
  bootstrapAdminEmail?: string;
  telegram?: TelegramNotifierPort;
  eventBus?: AppEventBus;
  /** DEV_LOGIN_ENABLED (only honoured with appEnv=local). */
  devLoginEnabled?: boolean;
}

export const adminAuthRoutes: FastifyPluginAsyncZod<AdminAuthRoutesOptions> = async (app, opts) => {
  const oauthStateCookieName = `${opts.sessionCookieName}_oauth_state`;
  const isSecureCookie = opts.appEnv !== 'local';
  const profile = (p: Omit<AdminPrincipal, 'sessionId'>) => ({
    id: p.id,
    email: p.email,
    name: p.name,
    role: p.role,
    approvalStatus: p.approvalStatus,
    providers: p.providers,
    branchIds: p.branchIds,
    isSuperAdmin: isSuperAdmin(p),
    testRole: p.testRole ?? null,
    realRole: p.testRole ? ('ADMIN' as const) : p.role,
    realIsSuperAdmin: isRealSuperAdmin(p),
  });

  const cookieAttrs = {
    httpOnly: true,
    secure: isSecureCookie,
    sameSite: 'Lax' as const,
    path: '/',
    domain: opts.cookieDomain,
  };

  app.get(
    '/api/v1/admin/auth/oauth/:provider/start',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Issue OAuth CSRF state and authorization URL (Google or Kakao)',
        params: oauthProviderParamsSchema,
        querystring: oauthStartQuerySchema,
        response: { 200: oauthStartResponseSchema },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.oauthStartIp, req.ip, reply);
      const { provider } = req.params;
      const { redirectUri } = req.query;
      const started = startOAuthFlow(
        { clock: opts.clock, oauth: opts.oauth, appSecret: opts.appSecret },
        provider,
        redirectUri,
      );
      reply.header('Cache-Control', 'no-store');
      reply.header(
        'Set-Cookie',
        serializeCookie(oauthStateCookieName, started.state, {
          ...cookieAttrs,
          maxAge: started.maxAgeSec,
        }),
      );
      return {
        data: {
          provider: started.provider,
          state: started.state,
          authorizeUrl: started.authorizeUrl,
        },
      };
    },
  );

  const registerOAuthCallback = (provider: OAuthProvider) => {
    app.post(
      `/api/v1/admin/auth/${provider}`,
      {
        schema: {
          tags: ['admin-auth'],
          summary: `Complete ${provider} OAuth login or pending registration`,
          body: oauthCallbackBodySchema,
          response: { 200: adminMeResponseSchema },
        },
      },
      async (req, reply) => {
        opts.rateLimiter.enforce(RATE_LIMITS.adminAuthIp, req.ip, reply);
        if (!opts.db) throw new Error('Database not configured');

        const cookies = parseCookies(req.headers.cookie);
        const cookieState = cookies[oauthStateCookieName];
        const clearStateCookie = serializeCookie(oauthStateCookieName, '', {
          ...cookieAttrs,
          maxAge: 0,
        });

        try {
          const result = await completeOAuthLogin(
            {
              db: opts.db,
              clock: opts.clock,
              oauth: opts.oauth,
              appSecret: opts.appSecret,
              ...(opts.bootstrapAdminEmail ? { bootstrapAdminEmail: opts.bootstrapAdminEmail } : {}),
              ...(opts.telegram ? { telegram: opts.telegram } : {}),
              consoleOrigin: opts.consoleOrigin,
            },
            {
              provider,
              code: req.body.code,
              redirectUri: req.body.redirectUri,
              state: req.body.state,
              ...(cookieState ? { cookieState } : {}),
              ip: req.ip,
              userAgent: req.headers['user-agent'] ?? null,
            },
          );

          const sessionCookie = serializeCookie(opts.sessionCookieName, result.rawSessionToken, {
            ...cookieAttrs,
            maxAge: result.maxAgeSec,
          });
          reply.header('Cache-Control', 'no-store');
          reply.header('Set-Cookie', [clearStateCookie, sessionCookie]);

          return {
            data: profile(result.principal),
          };
        } catch (err) {
          reply.header('Set-Cookie', clearStateCookie);
          throw err;
        }
      },
    );
  };

  registerOAuthCallback('google');
  registerOAuthCallback('kakao');

  // QA/E2E-only login without OAuth. Exists only when APP_ENV=local AND DEV_LOGIN_ENABLED=true
  // (env validation rejects the flag elsewhere), so it can never be reachable on dev/prod.
  if (opts.devLoginEnabled && opts.appEnv === 'local') {
    app.post(
      '/api/v1/admin/auth/dev-login',
      {
        schema: {
          hide: true,
          body: z.object({
            email: z.email(),
            name: z.string().trim().min(1).max(100).optional(),
            role: z.enum(['ADMIN', 'MANAGER', 'VIEWER']).default('ADMIN'),
            branchIds: z.array(z.uuid()).optional(),
          }),
          response: { 200: adminMeResponseSchema },
        },
      },
      async (req, reply) => {
        if (!opts.db) throw new Error('Database not configured');
        const db = opts.db;
        const now = opts.clock.now();
        const email = req.body.email.trim().toLowerCase();
        let [user] = await db.select().from(adminUsers).where(eq(adminUsers.email, email)).limit(1);
        if (!user) {
          [user] = await db
            .insert(adminUsers)
            .values({
              email,
              name: req.body.name ?? email.split('@')[0]!,
              role: req.body.role,
              approvalStatus: 'APPROVED',
              approvedAt: now,
            })
            .returning();
          const branchIds =
            req.body.branchIds ?? (await db.select({ id: branches.id }).from(branches)).map((b) => b.id);
          if (req.body.role !== 'ADMIN' && branchIds.length) {
            await db.insert(userBranchPermissions).values(branchIds.map((branchId) => ({ userId: user!.id, branchId })));
          }
        }
        if (user!.approvalStatus !== 'APPROVED') {
          throw new ForbiddenError('Account is not approved.', user!.approvalStatus === 'PENDING' ? 'ACCOUNT_PENDING_APPROVAL' : `ACCOUNT_${user!.approvalStatus}`);
        }
        const session = await createAdminSession(db, {
          userId: user!.id,
          ip: req.ip,
          userAgent: req.headers['user-agent'] ?? null,
          now,
        });
        await writeActivityLog(db, {
          actorType: 'ADMIN',
          actorId: user!.id,
          actorEmail: user!.email,
          actorName: user!.name,
          action: 'AUTH_LOGIN',
          targetType: 'ADMIN_USER',
          targetId: user!.id,
          targetSummary: `${user!.name} (${email})`,
          changes: { provider: 'dev-login' },
        });
        const principal = await loadAdminPrincipalBySessionToken(db, session.rawToken, now);
        reply.header('Cache-Control', 'no-store');
        reply.header(
          'Set-Cookie',
          serializeCookie(opts.sessionCookieName, session.rawToken, { ...cookieAttrs, maxAge: session.maxAgeSec }),
        );
        return {
          data: profile(principal!),
        };
      },
    );
  }

  app.get(
    '/api/v1/admin/auth/me',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Get authenticated admin profile, role, and permitted branch IDs',
        response: { 200: adminMeResponseSchema },
      },
    },
    async (req, reply) => {
      if (!opts.db) throw new Error('Database not configured');
      const principal = await authenticateAdminRequest(req, {
        db: opts.db,
        clock: opts.clock,
        sessionCookieName: opts.sessionCookieName,
        consoleOrigin: opts.consoleOrigin,
      });
      reply.header('Cache-Control', 'no-store');
      return {
        data: profile(principal),
      };
    },
  );

  app.patch(
    '/api/v1/admin/auth/me',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Update my display name (nickname)',
        body: z.object({ name: z.string().trim().min(1).max(50) }),
        response: { 200: adminMeResponseSchema },
      },
    },
    async (req, reply) => {
      if (!opts.db) throw new Error('Database not configured');
      const principal = await authenticateAdminRequest(req, {
        db: opts.db,
        clock: opts.clock,
        sessionCookieName: opts.sessionCookieName,
        consoleOrigin: opts.consoleOrigin,
      });
      const name = req.body.name;
      if (name !== principal.name) {
        await opts.db.transaction(async (tx) => {
          await tx
            .update(adminUsers)
            .set({ name, updatedAt: opts.clock.now() })
            .where(eq(adminUsers.id, principal.id));
          await writeActivityLog(tx, {
            actorType: 'ADMIN',
            actorId: principal.id,
            actorEmail: principal.email,
            actorName: name,
            ip: req.ip,
            action: 'USER_UPDATE',
            targetType: 'ADMIN_USER',
            targetId: principal.id,
            targetSummary: `${name}${principal.email ? ` (${principal.email})` : ''}`,
            changes: { name: { before: principal.name, after: name } },
          });
        });
      }
      reply.header('Cache-Control', 'no-store');
      return { data: profile({ ...principal, name }) };
    },
  );

  app.post(
    '/api/v1/admin/auth/logout',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Revoke current admin session and clear session cookie',
        response: { 200: logoutResponseSchema },
      },
    },
    async (req, reply) => {
      if (!opts.db) throw new Error('Database not configured');
      const principal = await authenticateAdminRequest(req, {
        db: opts.db,
        clock: opts.clock,
        sessionCookieName: opts.sessionCookieName,
        consoleOrigin: opts.consoleOrigin,
      });
      await revokeAdminSession(opts.db, principal.sessionId, opts.clock.now());
      opts.eventBus?.emit({ type: 'SESSION_REVOKED', occurredAt: opts.clock.now().toISOString() });
      await writeActivityLog(opts.db, {
        actorType: 'ADMIN',
        actorId: principal.id,
        actorEmail: principal.email,
        actorName: principal.name,
        ip: req.ip,
        action: 'AUTH_LOGOUT',
        targetType: 'ADMIN_USER',
        targetId: principal.id,
        targetSummary: `${principal.name}${principal.email ? ` (${principal.email})` : ''}`,
      });
      reply.header('Cache-Control', 'no-store');
      reply.header(
        'Set-Cookie',
        serializeCookie(opts.sessionCookieName, '', { ...cookieAttrs, maxAge: 0 }),
      );
      return { data: { loggedOut: true as const } };
    },
  );

  // Test mode (real ADMIN only; the SUPER_ADMIN test role only for a real super admin): this session is authorized as the chosen role until cleared or logout.
  // Both routes accept any effective role (min VIEWER) and check the REAL role, so it can always be turned off.
  const testModeAuth = async (req: FastifyRequest) => {
    const principal = await authenticateAdminRequest(req, {
      db: opts.db!,
      clock: opts.clock,
      sessionCookieName: opts.sessionCookieName,
      consoleOrigin: opts.consoleOrigin,
    });
    if (!isRealAdmin(principal)) {
      throw new ForbiddenError('Admin only.', 'FORBIDDEN');
    }
    return principal;
  };
  const logTestMode = (principal: AdminPrincipal, ip: string, details: string) =>
    writeActivityLog(opts.db!, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip,
      action: 'AUTH_TEST_MODE',
      targetType: 'ADMIN_USER',
      targetId: principal.id,
      targetSummary: `${principal.name}${principal.email ? ` (${principal.email})` : ''}`,
      details,
    });

  app.put(
    '/api/v1/admin/auth/test-mode',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Admin: view the console as another role (this session only; SUPER_ADMIN for super admins)',
        body: testModeBodySchema,
        response: { 200: adminMeResponseSchema },
      },
    },
    async (req, reply) => {
      if (!opts.db) throw new Error('Database not configured');
      const principal = await testModeAuth(req);
      const { role } = req.body;
      if (role === 'SUPER_ADMIN' && !isRealSuperAdmin(principal)) {
        throw new ForbiddenError('Super admin only.', 'FORBIDDEN_SUPER_ADMIN_ONLY');
      }
      const scoped = role === 'VIEWER' || role === 'MANAGER';
      const branchIds = scoped ? Array.from(new Set(req.body.branchIds)) : [];
      if (branchIds.length > 0) {
        const found = await opts.db
          .select({ id: branches.id })
          .from(branches)
          .where(inArray(branches.id, branchIds));
        if (found.length !== branchIds.length) {
          throw new ValidationError('Unknown branch id.');
        }
      }
      await setSessionTestMode(opts.db, principal.sessionId, { role, branchIds });
      await logTestMode(principal, req.ip, `test mode on: ${role}${scoped ? ` (${branchIds.length} branches)` : ''}`);
      const next = await loadAdminPrincipalBySessionToken(
        opts.db,
        parseCookies(req.headers.cookie)[opts.sessionCookieName]!,
        opts.clock.now(),
      );
      reply.header('Cache-Control', 'no-store');
      return { data: profile(next!) };
    },
  );

  app.delete(
    '/api/v1/admin/auth/test-mode',
    {
      schema: {
        tags: ['admin-auth'],
        summary: 'Admin: turn test mode off (back to the real role)',
        response: { 200: adminMeResponseSchema },
      },
    },
    async (req, reply) => {
      if (!opts.db) throw new Error('Database not configured');
      const principal = await testModeAuth(req);
      if (principal.testRole) {
        await setSessionTestMode(opts.db, principal.sessionId, null);
        await logTestMode(principal, req.ip, `test mode off: ${principal.testRole}`);
      }
      const next = await loadAdminPrincipalBySessionToken(
        opts.db,
        parseCookies(req.headers.cookie)[opts.sessionCookieName]!,
        opts.clock.now(),
      );
      reply.header('Cache-Control', 'no-store');
      return { data: profile(next!) };
    },
  );
};
