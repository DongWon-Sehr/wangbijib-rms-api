import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import type { AppEventBus, AppEventPayload } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DomainError, UnauthorizedError } from '../../infra/http/errors.js';
import { authenticateAdminRequest } from '../auth/guard.js';
import { isAdminSessionActive } from '../auth/session.js';
import type { NotificationRuntimeConfig } from './service.js';
import {
  correctEmailAndResend,
  getNotificationCounts,
  handleBrevoWebhook,
  listActivityFeed,
  listNotificationItems,
  clearNotifications,
  dismissNotification,
  markActivityFeedSeen,
  sendManualTemplateEmail,
} from './service.js';

export interface NotificationRoutesOptions {
  db?: Db;
  clock: ClockPort;
  eventBus: AppEventBus;
  sessionCookieName: string;
  consoleOrigin: string;
  emailWebhookSecret?: string;
  appEnv?: 'local' | 'dev' | 'prod';
  runtimeConfig?: NotificationRuntimeConfig;
}

const uuidSchema = z.uuid();
const sha = (v: string) => createHash('sha256').update(v).digest();
const secretMatches = (given: string | undefined, expected: string) =>
  given !== undefined && timingSafeEqual(sha(given), sha(expected));
export const SSE_MAX_CONNECTIONS_PER_SESSION = 5;
const SSE_KEEPALIVE_MS = 30_000;
// shortcut: per-process connection count; move to shared state only if the API runs as multiple instances.
const sseConnections = new Map<string, number>();

export const notificationRoutes: FastifyPluginAsyncZod<NotificationRoutesOptions> = async (
  app,
  opts,
) => {
  const authCfg = () => {
    if (!opts.db) throw new Error('Database not configured');
    return {
      db: opts.db,
      clock: opts.clock,
      sessionCookieName: opts.sessionCookieName,
      consoleOrigin: opts.consoleOrigin,
    };
  };

  // app.close() waits for open sockets, and a stream never ends on its own: end them so shutdown
  // reaches scheduler.stop() and the DB close instead of being SIGKILLed (infrastructure.md).
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const end of [...openStreams]) end();
  });

  // 6.1 GET /api/v1/admin/events (SSE)
  app.get(
    '/api/v1/admin/events',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Real-time SSE event stream scoped to admin branch permissions',
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const allowedSet = new Set(principal.branchIds);

      // reservation-api.md 11.2: cap concurrent SSE connections per session.
      const open = sseConnections.get(principal.sessionId) ?? 0;
      if (open >= SSE_MAX_CONNECTIONS_PER_SESSION) {
        throw new DomainError(429, 'RATE_LIMITED', 'Too many concurrent event streams for this session.', {
          maxConnections: SSE_MAX_CONNECTIONS_PER_SESSION,
        });
      }
      sseConnections.set(principal.sessionId, open + 1);

      reply.hijack();
      // hijack() bypasses Fastify's header serialization, so carry over CORS/security headers set by hooks.
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string | number | string[]>),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      reply.raw.write(': connected\n\n');

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        openStreams.delete(close);
        clearInterval(keepAlive);
        unsubscribe();
        const n = (sseConnections.get(principal.sessionId) ?? 1) - 1;
        if (n > 0) sseConnections.set(principal.sessionId, n);
        else sseConnections.delete(principal.sessionId);
        reply.raw.end();
      };
      // security policy 1.3: end the stream once the session is revoked or the account is no longer APPROVED.
      const recheck = async () => {
        const active = await isAdminSessionActive(opts.db!, principal.sessionId, opts.clock.now()).catch(
          () => true,
        );
        if (!active) close();
        return active;
      };

      const unsubscribe = opts.eventBus.subscribe((event: AppEventPayload) => {
        if (closed) return;
        if (event.type === 'USER_APPROVAL_CHANGED' || event.type === 'SESSION_REVOKED') void recheck();
        if (event.type === 'SESSION_REVOKED') return;
        if (event.type === 'USER_APPROVAL_CHANGED' && principal.role !== 'ADMIN') return;
        if (event.branchId && principal.role !== 'ADMIN' && !allowedSet.has(event.branchId)) {
          return;
        }
        const data = JSON.stringify({
          branchId: event.branchId ?? null,
          reservationId: event.reservationId ?? null,
          ...(event.changeType ? { changeType: event.changeType } : {}),
          occurredAt: event.occurredAt,
        });
        reply.raw.write(`event: ${event.type}\ndata: ${data}\n\n`);
      });

      const keepAlive = setInterval(() => {
        void recheck().then((active) => {
          if (active && !closed) reply.raw.write(': keep-alive\n\n');
        });
      }, SSE_KEEPALIVE_MS);
      keepAlive.unref();

      openStreams.add(close);
      req.raw.on('close', close);
    },
  );

  // 6.2 GET /api/v1/admin/notifications/counts
  app.get(
    '/api/v1/admin/notifications/counts',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'GNB Bell notification badge counts',
        response: {
          200: z.object({
            data: z.object({
              totalBadgeCount: z.number().int(),
              counts: z.object({
                bouncedEmails: z.number().int(),
                failedTelegram: z.number().int(),
                pendingApprovalUsers: z.number().int(),
              }),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await getNotificationCounts(opts.db!, principal, opts.clock);
      return { data };
    },
  );

  // 6.2 GET /api/v1/admin/notifications/items
  app.get(
    '/api/v1/admin/notifications/items',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'GNB Bell notification items',
        querystring: z.object({
          category: z
            .enum(['bouncedEmails', 'failedTelegram', 'pendingApprovalUsers'])
            .optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }),
        response: {
          200: z.object({
            data: z.object({
              items: z.array(
                z.object({
                  id: z.string(),
                  category: z.enum([
                    'bouncedEmails',
                    'failedTelegram',
                    'pendingApprovalUsers',
                  ]),
                  reservationId: z.string().nullable(),
                  reservationCode: z.string().nullable(),
                  branchId: z.string().nullable(),
                  branchNameKo: z.string().nullable(),
                  summary: z.string(),
                  occurredAt: z.string(),
                }),
              ),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const items = await listNotificationItems(opts.db!, principal, opts.clock, {
        ...(req.query.category ? { category: req.query.category } : {}),
        limit: req.query.limit,
      });
      return { data: { items } };
    },
  );

  // 6.2 GET /api/v1/admin/notifications/activity
  app.get(
    '/api/v1/admin/notifications/activity',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Header reservation activity feed',
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(50).default(20),
          before: z.string().optional(),
        }),
        response: {
          200: z.object({
            data: z.object({
              unreadCount: z.number().int(),
              items: z.array(
                z.object({
                  id: z.string(),
                  changeType: z.enum(['CREATED', 'UPDATED', 'CANCELLED']),
                  action: z.string(),
                  actorType: z.string(),
                  reservationId: z.string().nullable(),
                  reservationCode: z.string().nullable(),
                  branchId: z.string().nullable(),
                  branchNameKo: z.string().nullable(),
                  summary: z.string(),
                  occurredAt: z.string(),
                }),
              ),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await listActivityFeed(opts.db!, principal, {
        limit: req.query.limit,
        ...(req.query.before ? { before: req.query.before } : {}),
      });
      return { data };
    },
  );

  // 6.2 POST /api/v1/admin/notifications/activity/seen
  app.post(
    '/api/v1/admin/notifications/activity/seen',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Mark reservation activity feed as seen for current admin',
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      await markActivityFeedSeen(opts.db!, principal, opts.clock);
      return reply.status(204).send(null);
    },
  );

  // 6.2 Per-admin dismissal of header items (the underlying data stays; other admins are unaffected).
  const dismissRoute = (url: string, summary: string, params: z.ZodType<{ id: string }>, key: (id: string) => string) =>
    app.delete(
      url,
      { schema: { tags: ['Admin Notifications'], summary, params, response: { 204: z.null() } } },
      async (req, reply) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
        await dismissNotification(opts.db!, principal, key((req.params as { id: string }).id.toLowerCase()));
        return reply.status(204).send(null);
      },
    );
  const clearRoute = (url: string, summary: string, feed: 'items' | 'activity') =>
    app.post(url, { schema: { tags: ['Admin Notifications'], summary, response: { 204: z.null() } } }, async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      await clearNotifications(opts.db!, principal, feed);
      return reply.status(204).send(null);
    });
  dismissRoute(
    '/api/v1/admin/notifications/items/:id',
    'Dismiss one bell item for the current admin (id as returned by GET items)',
    z.object({ id: z.string().regex(/^(bounce|tg|user):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) }),
    (id) => id,
  );
  clearRoute('/api/v1/admin/notifications/items/clear', 'Clear all current bell items for the current admin', 'items');
  dismissRoute(
    '/api/v1/admin/notifications/activity/:id',
    'Dismiss one reservation activity feed item for the current admin',
    z.object({ id: uuidSchema }),
    (id) => `activity:${id}`,
  );
  clearRoute('/api/v1/admin/notifications/activity/clear', 'Clear the reservation activity feed for the current admin', 'activity');

  // 6.11 POST /api/v1/admin/reservations/:id/email/correct-and-resend
  app.post(
    '/api/v1/admin/reservations/:id/email/correct-and-resend',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Correct guest email, rotate manage token, and resend confirmation email',
        params: z.object({ id: uuidSchema }),
        body: z.object({ newEmail: z.email().max(255) }),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              guestEmail: z.string(),
              manageTokenRotated: z.literal(true),
              emailLogId: uuidSchema,
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await correctEmailAndResend(
        opts.db!,
        principal,
        req.params.id,
        req.body.newEmail,
        opts.runtimeConfig!,
      );
      return { data };
    },
  );

  // 6.12 POST /api/v1/admin/reservations/:id/email/send-template
  app.post(
    '/api/v1/admin/reservations/:id/email/send-template',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Send manual DB template or resend BOOKING_CONFIRMED email',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          templateId: uuidSchema.optional(),
          systemTemplate: z.literal('BOOKING_CONFIRMED').optional(),
          altBranchId: uuidSchema.optional(),
          variables: z.object({ customNote: z.string().max(1000).optional() }).optional(),
        }),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              emailLogId: uuidSchema,
              recipientEmail: z.string(),
              status: z.literal('SENT'),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await sendManualTemplateEmail(
        opts.db!,
        principal,
        req.params.id,
        {
          ...(req.body.templateId ? { templateId: req.body.templateId } : {}),
          ...(req.body.systemTemplate ? { systemTemplate: req.body.systemTemplate } : {}),
          ...(req.body.altBranchId ? { altBranchId: req.body.altBranchId } : {}),
          ...(req.body.variables ? { variables: req.body.variables } : {}),
        },
        opts.runtimeConfig!,
      );
      return { data };
    },
  );

  // 9.2 POST /api/v1/webhooks/brevo
  app.post(
    '/api/v1/webhooks/brevo',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'Brevo delivery and bounce webhook',
        body: z.record(z.string(), z.unknown()),
        response: {
          200: z.object({ ok: z.literal(true), duplicate: z.boolean(), processed: z.boolean() }),
        },
      },
    },
    async (req) => {
      const secretHeader =
        (req.headers['x-brevo-webhook-secret'] as string | undefined) ??
        (req.headers['authorization']?.replace(/^Bearer\s+/i, '') as string | undefined);
      // Signed requests only when a secret is configured; prod never accepts unsigned calls (env also requires it).
      const expected = opts.emailWebhookSecret;
      if (expected ? !secretMatches(secretHeader, expected) : opts.appEnv === 'prod') {
        throw new UnauthorizedError('Invalid Brevo webhook secret.');
      }
      const res = await handleBrevoWebhook(
        opts.db!,
        secretHeader,
        opts.emailWebhookSecret,
        req.body,
        opts.runtimeConfig!.outbox,
      );
      return { ok: true as const, ...res };
    },
  );
};
