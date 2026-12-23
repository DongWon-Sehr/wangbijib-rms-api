import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import { ValidationError } from '../../infra/http/errors.js';
import { runIdempotent } from '../../infra/http/idempotency.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { authenticateAdminRequest, isSuperAdmin } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import {
  changeAdminReservationStatus,
  createAdminReservation,
  deleteAdminReservation,
  transferAdminReservation,
  clearAdminTransferRequest,
  updateAdminReservation,
} from './command-service.js';
import {
  getAdminCalendar,
  getAdminReservationDetail,
  listAdminReservations,
  listDuplicateGroups,
  markAllReservationsRead,
  markReservationRead,
} from './query-service.js';
import {
  adminCalendarQuerySchema,
  adminCalendarResponseSchema,
  adminChangeStatusBodySchema,
  adminChangeStatusResponseSchema,
  adminCreateReservationBodySchema,
  adminDuplicateGroupsQuerySchema,
  adminDuplicateGroupsResponseSchema,
  adminListReservationsQuerySchema,
  adminListReservationsResponseSchema,
  adminReservationDetailResponseSchema,
  adminTransferBodySchema,
  adminUpdateReservationBodySchema,
  markAllReadQuerySchema,
  markAllReadResponseSchema,
  markReadResponseSchema,
  reservationIdParamsSchema,
} from './schemas.js';

type EmailLog = Pick<
  z.infer<typeof adminReservationDetailResponseSchema>['data']['emailLogs'][number],
  'id' | 'templateId' | 'systemTemplateCode' | 'altBranchId' | 'status' | 'sentAt' | 'bouncedAt' | 'createdAt'
>;

export interface AdminReservationRoutesOptions {
  db?: Db;
  clock: ClockPort;
  sessionCookieName: string;
  consoleOrigin: string;
  notifications?: NotificationRuntimeConfig;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireIdempotencyKey(header: string | string[] | undefined): string {
  const key = Array.isArray(header) ? header[0] : header;
  if (!key || !UUID_RE.test(key.trim())) {
    throw new ValidationError('Idempotency-Key header (UUID) is required.', {
      header: 'Idempotency-Key',
    });
  }
  return key.trim();
}

export const adminReservationRoutes: FastifyPluginAsyncZod<AdminReservationRoutesOptions> = async (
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

  // Every role sees a mail log summary; recipient, subject, provider ids, errors and Telegram logs are super admin only.
  const forViewer = <T extends { emailLogs: EmailLog[]; telegramLogs: unknown[] }>(principal: AdminPrincipal, d: T) =>
    isSuperAdmin(principal)
      ? d
      : {
          ...d,
          emailLogs: d.emailLogs.map(({ id, templateId, systemTemplateCode, altBranchId, status, sentAt, bouncedAt, createdAt }) => ({
            id,
            templateId,
            systemTemplateCode,
            altBranchId,
            status,
            sentAt,
            bouncedAt,
            createdAt,
          })),
          telegramLogs: [],
        };

  app.get(
    '/api/v1/admin/calendar',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Get month/week/day reservation calendar aggregates and slot chips',
        querystring: adminCalendarQuerySchema,
        response: { 200: adminCalendarResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      const data = await getAdminCalendar(cfg.db, principal, {
        view: req.query.view,
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        ...(req.query.branchIds ? { branchIds: req.query.branchIds } : {}),
        ...(req.query.branchId ? { branchId: req.query.branchId } : {}),
        ...(req.query.status ? { status: req.query.status } : {}),
        now: cfg.clock.now(),
      });
      return { data };
    },
  );

  app.get(
    '/api/v1/admin/reservations',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'List reservations with filters, search, sorting, pagination, and per-user read state',
        querystring: adminListReservationsQuerySchema,
        response: { 200: adminListReservationsResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      return listAdminReservations(cfg.db, principal, {
        dateType: req.query.dateType,
        sortBy: req.query.sortBy,
        sortOrder: req.query.sortOrder,
        page: req.query.page,
        pageSize: req.query.pageSize,
        ...(req.query.branchIds ? { branchIds: req.query.branchIds } : {}),
        ...(req.query.branchId ? { branchId: req.query.branchId } : {}),
        ...(req.query.dateFrom ? { dateFrom: req.query.dateFrom } : {}),
        ...(req.query.dateTo ? { dateTo: req.query.dateTo } : {}),
        ...(req.query.status ? { status: req.query.status } : {}),
        ...(req.query.depositStatus ? { depositStatus: req.query.depositStatus } : {}),
        ...(req.query.search ? { search: req.query.search } : {}),
        ...(req.query.unreadOnly !== undefined ? { unreadOnly: req.query.unreadOnly } : {}),
        ...(req.query.duplicatesOnly !== undefined
          ? { duplicatesOnly: req.query.duplicatesOnly }
          : {}),
        ...(req.query.emailBounceStatus
          ? { emailBounceStatus: req.query.emailBounceStatus }
          : {}),
        ...(req.query.telegramStatus ? { telegramStatus: req.query.telegramStatus } : {}),
        ...(req.query.transferRequested !== undefined ? { transferRequested: req.query.transferRequested } : {}),
      });
    },
  );

  app.get(
    '/api/v1/admin/reservations/duplicate-groups',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Upcoming duplicate suspects grouped by shared email or phone (transitive)',
        querystring: adminDuplicateGroupsQuerySchema,
        response: { 200: adminDuplicateGroupsResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      return listDuplicateGroups(cfg.db, principal, req.query);
    },
  );

  app.get(
    '/api/v1/admin/reservations/:id',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Get full reservation detail for admin console',
        params: reservationIdParamsSchema,
        response: { 200: adminReservationDetailResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      const data = await getAdminReservationDetail(cfg.db, principal, req.params.id);
      return { data: forViewer(principal, data) };
    },
  );

  app.post(
    '/api/v1/admin/reservations/read-all',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Mark every reservation visible to the current admin (optionally narrowed by branchIds) as read',
        querystring: markAllReadQuerySchema,
        response: { 200: markAllReadResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      const data = await markAllReservationsRead(cfg.db, principal, req.query.branchIds);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/reservations/:id/read',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Idempotently mark reservation as read for current admin user',
        params: reservationIdParamsSchema,
        response: { 200: markReadResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'VIEWER');
      reply.header('Cache-Control', 'no-store');
      const data = await markReservationRead(cfg.db, principal, req.params.id);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/reservations',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Create a manual CONFIRMED reservation (MANAGER+)',
        body: adminCreateReservationBodySchema,
        response: { 201: adminReservationDetailResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'MANAGER');
      const idemKey = requireIdempotencyKey(req.headers['idempotency-key']);

      const result = await runIdempotent({
        db: cfg.db,
        key: idemKey,
        scope: `admin:reservation:create:${principal.id}`,
        payload: req.body,
        now: cfg.clock.now(),
        run: async () => {
          const data = await createAdminReservation(
            cfg.db,
            cfg.clock,
            principal,
            req.body,
            req.ip,
            opts.notifications,
          );
          opts.notifications?.outbox.eventBus.emit({
            type: 'RESERVATION_CHANGED',
            branchId: data.branchId,
            reservationId: data.id,
            changeType: 'CREATED',
            occurredAt: cfg.clock.now().toISOString(),
          });
          return { status: 201, body: { data: forViewer(principal, data) } };
        },
      });
      reply.header('Cache-Control', 'no-store');
      return reply.status(201).send(result.body);
    },
  );

  app.patch(
    '/api/v1/admin/reservations/:id',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Update reservation details with optimistic locking (MANAGER+)',
        params: reservationIdParamsSchema,
        body: adminUpdateReservationBodySchema,
        response: { 200: adminReservationDetailResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'MANAGER');
      reply.header('Cache-Control', 'no-store');
      const data = await updateAdminReservation(
        cfg.db,
        cfg.clock,
        principal,
        req.params.id,
        req.body,
        req.ip,
        opts.notifications,
      );
      opts.notifications?.outbox.eventBus.emit({
        type: 'RESERVATION_CHANGED',
        branchId: data.branchId,
        reservationId: data.id,
        changeType: 'UPDATED',
        occurredAt: cfg.clock.now().toISOString(),
      });
      return { data: forViewer(principal, data) };
    },
  );

  app.patch(
    '/api/v1/admin/reservations/:id/status',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Change reservation status (CONFIRMED/NO_SHOW/CANCELLED) with optimistic locking',
        params: reservationIdParamsSchema,
        body: adminChangeStatusBodySchema,
        response: { 200: adminChangeStatusResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'MANAGER');
      reply.header('Cache-Control', 'no-store');
      const data = await changeAdminReservationStatus(
        cfg.db,
        cfg.clock,
        principal,
        req.params.id,
        req.body,
        req.ip,
        opts.notifications,
      );
      opts.notifications?.outbox.eventBus.emit({
        type: 'RESERVATION_CHANGED',
        branchId: data.branchId,
        reservationId: data.id,
        changeType: req.body.status === 'CANCELLED' ? 'CANCELLED' : 'UPDATED',
        occurredAt: cfg.clock.now().toISOString(),
      });
      return { data: forViewer(principal, data) };
    },
  );

  app.post(
    '/api/v1/admin/reservations/:id/transfer',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Transfer a CONFIRMED reservation to another branch atomically (MANAGER+)',
        params: reservationIdParamsSchema,
        body: adminTransferBodySchema,
        response: { 201: adminReservationDetailResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'MANAGER');
      const idemKey = requireIdempotencyKey(req.headers['idempotency-key']);

      const result = await runIdempotent({
        db: cfg.db,
        key: idemKey,
        scope: `admin:reservation:transfer:${req.params.id}`,
        payload: req.body,
        now: cfg.clock.now(),
        run: async () => {
          const data = await transferAdminReservation(
            cfg.db,
            cfg.clock,
            principal,
            req.params.id,
            req.body,
            req.ip,
            opts.notifications,
          );
          if (opts.notifications) {
            const occurredAt = cfg.clock.now().toISOString();
            if (data.transferredFrom) {
              opts.notifications.outbox.eventBus.emit({
                type: 'RESERVATION_CHANGED',
                branchId: data.transferredFrom.branchId,
                reservationId: data.transferredFrom.id,
                changeType: 'CANCELLED',
                occurredAt,
              });
            }
            opts.notifications.outbox.eventBus.emit({
              type: 'RESERVATION_CHANGED',
              branchId: data.branchId,
              reservationId: data.id,
              changeType: 'CREATED',
              occurredAt,
            });
          }
          return { status: 201, body: { data: forViewer(principal, data) } };
        },
      });
      reply.header('Cache-Control', 'no-store');
      return reply.status(201).send(result.body);
    },
  );
  app.delete(
    '/api/v1/admin/reservations/:id/transfer-request',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Clear the branch-change request marker (transferRequestedAt) when the guest keeps the branch (MANAGER+). Idempotent',
        params: reservationIdParamsSchema,
        response: { 200: adminReservationDetailResponseSchema },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'MANAGER');
      reply.header('Cache-Control', 'no-store');
      const data = await clearAdminTransferRequest(cfg.db, cfg.clock, principal, req.params.id, req.ip);
      opts.notifications?.outbox.eventBus.emit({
        type: 'RESERVATION_CHANGED',
        branchId: data.branchId,
        reservationId: data.id,
        changeType: 'UPDATED',
        occurredAt: cfg.clock.now().toISOString(),
      });
      return { data: forViewer(principal, data) };
    },
  );
  app.delete(
    '/api/v1/admin/reservations/:id',
    {
      schema: {
        tags: ['admin-reservations'],
        summary: 'Hard delete a reservation and its logs, payments and jobs (ADMIN). 409 CONFLICT while a deposit is held, kept or being paid',
        params: reservationIdParamsSchema,
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      const cfg = authCfg();
      const principal = await authenticateAdminRequest(req, cfg, 'ADMIN');
      const { branchId } = await deleteAdminReservation(cfg.db, cfg.clock, principal, req.params.id, req.ip);
      // No reservationId: other consoles just refetch lists, calendar and analytics.
      opts.notifications?.outbox.eventBus.emit({
        type: 'RESERVATION_CHANGED',
        branchId,
        occurredAt: cfg.clock.now().toISOString(),
      });
      return reply.status(204).send(null);
    },
  );
};
