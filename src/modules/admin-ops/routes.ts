import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { authenticateAdminRequest } from '../auth/guard.js';
import {
  createMailTemplate,
  createManualHoliday,
  deleteMailTemplate,
  deleteManualHoliday,
  getAdminAnalytics,
  getSlotDefaults,
  getSlotOverrides,
  listActivityLogs,
  listAdminBranches,
  listAdminUsers,
  listHolidays,
  listMailTemplates,
  listTelegramChannels,
  patchSlotOverrides,
  replaceOperatingHours,
  replaceSlotDefaults,
  syncPublicHolidaysFromApi,
  updateAdminBranch,
  updateAdminUser,
  updateHoliday,
  updateMailTemplate,
  updateTelegramChannel,
} from './service.js';

export interface AdminOpsRoutesOptions {
  db?: Db;
  clock: ClockPort;
  eventBus: AppEventBus;
  sessionCookieName: string;
  consoleOrigin: string;
  dataGoKrServiceKey?: string;
}

const uuidSchema = z.uuid();
const ymdSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmmSchema = z.string().regex(/^\d{2}:\d{2}$/);

export const adminOpsRoutes: FastifyPluginAsyncZod<AdminOpsRoutesOptions> = async (app, opts) => {
  const authCfg = () => {
    if (!opts.db) throw new Error('Database not configured');
    return {
      db: opts.db,
      clock: opts.clock,
      sessionCookieName: opts.sessionCookieName,
      consoleOrigin: opts.consoleOrigin,
    };
  };

  // 7.1 Branches & Operating Hours
  app.get(
    '/api/v1/admin/branches',
    { schema: { tags: ['Admin Operations'], summary: 'List permitted branches and operating hours' } },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await listAdminBranches(opts.db!, principal);
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/branches/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update branch settings/policies (MANAGER+, telegramChatId ADMIN only)',
        params: z.object({ id: uuidSchema }),
        body: z.record(z.string(), z.unknown()),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await updateAdminBranch(
        opts.db!,
        principal,
        req.params.id,
        req.body,
        opts.clock,
        opts.eventBus,
      );
      return { data };
    },
  );

  app.put(
    '/api/v1/admin/branches/:id/operating-hours',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Atomically replace 7-day operating hours for a branch (MANAGER+)',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          hours: z
            .array(
              z.object({
                dayOfWeek: z.number().int().min(0).max(6),
                isClosed: z.boolean(),
                openTime: hhmmSchema,
                closeTime: hhmmSchema,
                breakStartTime: hhmmSchema.nullable().optional(),
                breakEndTime: hhmmSchema.nullable().optional(),
              }),
            )
            .length(7),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      await replaceOperatingHours(
        opts.db!,
        principal,
        req.params.id,
        req.body.hours,
        opts.clock,
        opts.eventBus,
      );
      return { ok: true };
    },
  );

  // 7.1.1 & 7.2 Slots Defaults & Overrides
  app.get(
    '/api/v1/admin/slots/defaults',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Get default 10-minute slots for a branch',
        querystring: z.object({ branchId: uuidSchema }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await getSlotDefaults(opts.db!, principal, req.query.branchId);
      return { data };
    },
  );

  app.put(
    '/api/v1/admin/slots/defaults',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Replace default 10-minute slots for a branch (MANAGER+)',
        querystring: z.object({ branchId: uuidSchema }),
        body: z.object({
          slots: z.array(
            z.object({ slotTime: hhmmSchema, capacity: z.number().int().min(0).max(50) }),
          ),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      await replaceSlotDefaults(
        opts.db!,
        principal,
        req.query.branchId,
        req.body.slots,
        opts.clock,
        opts.eventBus,
      );
      return { ok: true };
    },
  );

  app.get(
    '/api/v1/admin/slots/overrides',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Get date-specific slot overrides',
        querystring: z.object({
          branchId: uuidSchema,
          dateFrom: ymdSchema,
          dateTo: ymdSchema,
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await getSlotOverrides(
        opts.db!,
        principal,
        req.query.branchId,
        req.query.dateFrom,
        req.query.dateTo,
      );
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/slots/overrides',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Bulk update/clear date-specific slot overrides (MANAGER+)',
        body: z.object({
          branchId: uuidSchema,
          dates: z.array(ymdSchema).min(1).max(31),
          slotTimes: z.array(hhmmSchema).min(1),
          capacity: z.number().int().min(0).max(50).nullable(),
          reason: z.string().max(200).optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      await patchSlotOverrides(
        opts.db!,
        principal,
        {
          branchId: req.body.branchId,
          dates: req.body.dates,
          slotTimes: req.body.slotTimes,
          capacity: req.body.capacity,
          ...(req.body.reason ? { reason: req.body.reason } : {}),
        },
        opts.clock,
        opts.eventBus,
      );
      return { ok: true };
    },
  );

  // 7.4 Public Holidays
  app.get(
    '/api/v1/admin/holidays',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'List Korean public holidays',
        querystring: z.object({ year: z.coerce.number().int().min(2020).max(2100).optional() }),
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await listHolidays(opts.db!, req.query.year);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/holidays',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Add a manual public holiday (ADMIN)',
        body: z.object({ holidayDate: ymdSchema, name: z.string().min(1).max(100) }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      await createManualHoliday(opts.db!, principal, req.body, opts.clock, opts.eventBus);
      return reply.status(201).send({ ok: true });
    },
  );

  app.patch(
    '/api/v1/admin/holidays/:date',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Toggle holiday active state or edit manual holiday name (ADMIN)',
        params: z.object({ date: ymdSchema }),
        body: z.object({ name: z.string().min(1).max(100).optional(), isActive: z.boolean().optional() }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      await updateHoliday(
        opts.db!,
        principal,
        req.params.date,
        {
          ...(req.body.name ? { name: req.body.name } : {}),
          ...(req.body.isActive !== undefined ? { isActive: req.body.isActive } : {}),
        },
        opts.clock,
        opts.eventBus,
      );
      return { ok: true };
    },
  );

  app.delete(
    '/api/v1/admin/holidays/:date',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Delete a manual public holiday (ADMIN)',
        params: z.object({ date: ymdSchema }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      await deleteManualHoliday(opts.db!, principal, req.params.date, opts.clock, opts.eventBus);
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/api/v1/admin/holidays/sync',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Sync Korean public holidays from data.go.kr (ADMIN)',
        body: z.object({ year: z.number().int().min(2020).max(2100) }).optional(),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const year = req.body?.year ?? opts.clock.now().getUTCFullYear();
      const data = await syncPublicHolidaysFromApi(
        opts.db!,
        opts.dataGoKrServiceKey,
        year,
        opts.clock,
        opts.eventBus,
        principal,
      );
      return { data };
    },
  );

  // 8.1 Mail Templates
  app.get(
    '/api/v1/admin/mail-templates',
    { schema: { tags: ['Admin Operations'], summary: 'List manual mail templates' } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await listMailTemplates(opts.db!);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/mail-templates',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Create a manual mail template (MANAGER+)',
        body: z.object({
          name: z.string().min(1).max(120),
          locale: z.enum(['en', 'ko', 'ja', 'zh']).default('en'),
          subject: z.string().min(1).max(200),
          bodyHtml: z.string().min(1).max(20000),
          requiresAltBranch: z.boolean().default(false),
        }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await createMailTemplate(opts.db!, principal, req.body);
      return reply.status(201).send({ data });
    },
  );

  app.patch(
    '/api/v1/admin/mail-templates/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update a manual mail template (MANAGER+)',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          name: z.string().min(1).max(120).optional(),
          locale: z.enum(['en', 'ko', 'ja', 'zh']).optional(),
          subject: z.string().min(1).max(200).optional(),
          bodyHtml: z.string().min(1).max(20000).optional(),
          requiresAltBranch: z.boolean().optional(),
          isActive: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const data = await updateMailTemplate(
        opts.db!,
        principal,
        req.params.id,
        {
          ...(req.body.name ? { name: req.body.name } : {}),
          ...(req.body.locale ? { locale: req.body.locale } : {}),
          ...(req.body.subject ? { subject: req.body.subject } : {}),
          ...(req.body.bodyHtml !== undefined ? { bodyHtml: req.body.bodyHtml } : {}),
          ...(req.body.requiresAltBranch !== undefined
            ? { requiresAltBranch: req.body.requiresAltBranch }
            : {}),
          ...(req.body.isActive !== undefined ? { isActive: req.body.isActive } : {}),
        },
        opts.clock,
      );
      return { data };
    },
  );

  app.delete(
    '/api/v1/admin/mail-templates/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Delete a manual mail template (MANAGER+)',
        params: z.object({ id: uuidSchema }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      await deleteMailTemplate(opts.db!, principal, req.params.id);
      return reply.status(204).send(null);
    },
  );

  // 8.5 Telegram Channels
  app.get(
    '/api/v1/admin/telegram-channels',
    { schema: { tags: ['Admin Operations'], summary: 'List HQ/ALERT Telegram channels (ADMIN)' } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await listTelegramChannels(opts.db!);
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/telegram-channels/:code',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update HQ or ALERT Telegram chat ID (ADMIN)',
        params: z.object({ code: z.enum(['HQ', 'ALERT']) }),
        body: z.object({ chatId: z.string().max(64).nullable() }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await updateTelegramChannel(
        opts.db!,
        principal,
        req.params.code,
        req.body.chatId,
        opts.clock,
      );
      return { data };
    },
  );

  // 8.2 Users & Approvals
  app.get(
    '/api/v1/admin/users',
    { schema: { tags: ['Admin Operations'], summary: 'List admin users and branch permissions (ADMIN)' } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await listAdminUsers(opts.db!);
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/users/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Approve/reject/disable admin user or update role/branches (ADMIN)',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          role: z.enum(['ADMIN', 'MANAGER', 'VIEWER']).optional(),
          approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'DISABLED']).optional(),
          rejectedReason: z.string().max(500).nullable().optional(),
          branchIds: z.array(uuidSchema).optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      await updateAdminUser(
        opts.db!,
        principal,
        req.params.id,
        {
          ...(req.body.role ? { role: req.body.role } : {}),
          ...(req.body.approvalStatus ? { approvalStatus: req.body.approvalStatus } : {}),
          ...(req.body.rejectedReason !== undefined
            ? { rejectedReason: req.body.rejectedReason }
            : {}),
          ...(req.body.branchIds ? { branchIds: req.body.branchIds } : {}),
        },
        opts.clock,
        opts.eventBus,
      );
      return { ok: true };
    },
  );

  // 8.3 Activity Logs
  app.get(
    '/api/v1/admin/activity-logs',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'List paginated audit activity logs (ADMIN)',
        querystring: z.object({
          action: z.string().optional(),
          actorType: z.enum(['ADMIN', 'GUEST', 'SYSTEM', 'WEBHOOK']).optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return listActivityLogs(opts.db!, {
        ...(req.query.action ? { action: req.query.action } : {}),
        ...(req.query.actorType ? { actorType: req.query.actorType } : {}),
        page: req.query.page,
        pageSize: req.query.pageSize,
      });
    },
  );

  // 8.4 Analytics
  app.get(
    '/api/v1/admin/analytics',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Reservation & deposit analytics scoped to permitted branches',
        querystring: z.object({
          dateFrom: ymdSchema,
          dateTo: ymdSchema,
          branchIds: z.string().optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await getAdminAnalytics(opts.db!, principal, {
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        ...(req.query.branchIds ? { branchIds: req.query.branchIds } : {}),
      });
      return { data };
    },
  );
};
