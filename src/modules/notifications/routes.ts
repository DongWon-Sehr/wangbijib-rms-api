import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import type { AppEventBus, AppEventPayload } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { authenticateAdminRequest } from '../auth/guard.js';
import type { NotificationRuntimeConfig } from './service.js';
import {
  correctEmailAndResend,
  getNotificationCounts,
  handleBrevoWebhook,
  listActivityFeed,
  listNotificationItems,
  markActivityFeedSeen,
  resendTelegramNotification,
  sendManualTemplateEmail,
} from './service.js';

export interface NotificationRoutesOptions {
  db?: Db;
  clock: ClockPort;
  eventBus: AppEventBus;
  sessionCookieName: string;
  consoleOrigin: string;
  emailWebhookSecret?: string;
  runtimeConfig?: NotificationRuntimeConfig;
}

const uuidSchema = z.uuid();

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

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.write(': connected\n\n');

      const unsubscribe = opts.eventBus.subscribe((event: AppEventPayload) => {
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
        reply.raw.write(': keep-alive\n\n');
      }, 30_000);
      keepAlive.unref();

      req.raw.on('close', () => {
        clearInterval(keepAlive);
        unsubscribe();
      });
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
                upcomingVisits: z.number().int(),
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
            .enum(['bouncedEmails', 'failedTelegram', 'upcomingVisits', 'pendingApprovalUsers'])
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
                    'upcomingVisits',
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

  // 6.10 POST /api/v1/admin/reservations/:id/notify/telegram
  app.post(
    '/api/v1/admin/reservations/:id/notify/telegram',
    {
      schema: {
        tags: ['Admin Notifications'],
        summary: 'Manually resend Telegram alert for reservation (60s cooldown)',
        params: z.object({ id: uuidSchema }),
        body: z
          .object({
            targets: z.array(z.enum(['BRANCH', 'HQ'])).min(1).default(['BRANCH', 'HQ']),
          })
          .optional(),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              telegramStatus: z.enum(['PENDING', 'SENT', 'PARTIAL_FAILED', 'FAILED', 'SKIPPED']),
              telegramLastSentAt: z.string().nullable(),
              results: z.array(
                z.object({
                  logId: uuidSchema,
                  target: z.enum(['BRANCH', 'HQ']),
                  status: z.enum(['SENT', 'FAILED', 'SKIPPED']),
                  errorMessage: z.string().nullable(),
                }),
              ),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await resendTelegramNotification(
        opts.db!,
        principal,
        req.params.id,
        req.body?.targets ?? ['BRANCH', 'HQ'],
        opts.runtimeConfig!.outbox,
        opts.consoleOrigin,
      );
      return { data };
    },
  );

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
