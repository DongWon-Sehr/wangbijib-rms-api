import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../infra/db/client.js';
import type { OAuthProvider } from '../../infra/db/schema/admin.js';
import { parseCookies, serializeCookie } from '../../infra/http/cookies.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { OAuthPort } from '../../ports/oauth.port.js';
import type { TelegramNotifierPort } from '../../ports/telegram.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { authenticateAdminRequest } from './guard.js';
import {
  adminMeResponseSchema,
  logoutResponseSchema,
  oauthCallbackBodySchema,
  oauthProviderParamsSchema,
  oauthStartQuerySchema,
  oauthStartResponseSchema,
} from './schemas.js';
import { completeOAuthLogin, startOAuthFlow } from './service.js';
import { revokeAdminSession } from './session.js';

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
}

export const adminAuthRoutes: FastifyPluginAsyncZod<AdminAuthRoutesOptions> = async (app, opts) => {
  const oauthStateCookieName = `${opts.sessionCookieName}_oauth_state`;
  const isSecureCookie = opts.appEnv !== 'local';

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
      opts.rateLimiter.enforce(RATE_LIMITS.adminAuthIp, req.ip, reply);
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
            data: {
              id: result.principal.id,
              email: result.principal.email,
              name: result.principal.name,
              role: result.principal.role,
              approvalStatus: result.principal.approvalStatus,
              providers: result.principal.providers,
              branchIds: result.principal.branchIds,
            },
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
        data: {
          id: principal.id,
          email: principal.email,
          name: principal.name,
          role: principal.role,
          approvalStatus: principal.approvalStatus,
          providers: principal.providers,
          branchIds: principal.branchIds,
        },
      };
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
};
