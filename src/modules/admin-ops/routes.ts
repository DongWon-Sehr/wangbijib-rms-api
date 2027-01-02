import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import { FEE_BEARERS, LEGACY_CHARGE_SOURCES, SETTLEMENT_ITEM_KINDS, SETTLEMENT_STATUSES } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { ValidationError } from '../../infra/http/errors.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import { assertSuperAdmin, authenticateAdminRequest } from '../auth/guard.js';
import { MAIL_TEMPLATE_PRESETS, SYSTEM_EMAIL_TEMPLATE_CODES } from '../notifications/templates.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { getMailSignature } from '../notifications/signature.js';
import { importLegacyReservationsCsv } from './legacy-import.js';
import { getSiteSettings, setAllLocationsMap } from './site-settings.js';
import { getBookingPolicy, updateBookingPolicy } from './booking-policy.js';
import { changeStatements, confirmSettlements, getSettlementMonths, getSettlementOverview, getStatements } from './settlement-statements.js';
import { mapSettlementCharge } from './settlements.js';

// Editor HTML (inline styles, pasted mail markup) runs long; 100k chars stays far below the body limit.
const TEMPLATE_BODY_MAX = 100_000;
import {
  alertAdminUserDecision,
  changeAdminUser,
  createAdminBranch,
  createAdminUser,
  createMailTemplate,
  createManualHoliday,
  deleteMailTemplate,
  deleteManualHoliday,
  getAdminAnalytics,
  getEffectiveSlots,
  getSlotDefaults,
  getSlotOverrides,
  listActivityLogs,
  listAdminBranches,
  listAdminUsers,
  listBouncedEmails,
  listHolidays,
  listMailTemplates,
  listSystemMailTemplates,
  previewMailTemplate,
  updateSystemMailTemplate,
  updateMailSignature,
  listTelegramChannels,
  reorderAdminBranches,
  patchSlotOverrides,
  replaceOperatingHours,
  replaceSlotDefaults,
  syncPublicHolidaysFromApi,
  updateAdminBranch,
  updateHoliday,
  updateMailTemplate,
  updateTelegramChannel,
} from './service.js';

export interface AdminOpsRoutesOptions {
  db?: Db;
  clock: ClockPort;
  eventBus: AppEventBus;
  rateLimiter: RateLimiter;
  sessionCookieName: string;
  consoleOrigin: string;
  /** Booking site origin: brand logo and sample manage link in mail template previews. */
  bookingOrigin?: string;
  dataGoKrServiceKey?: string;
  /** Legacy import: the deposit payment-link mail for legacy reservations still owing a deposit. */
  notifications?: NotificationRuntimeConfig;
}

const uuidSchema = z.uuid();
const ymdSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmmSchema = z.string().regex(/^\d{2}:\d{2}$/);
const roleSchema = z.enum(['ADMIN', 'MANAGER', 'VIEWER']);
const approvalStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'DISABLED']);
// reservation-api.md: `branchIds` CSV with single `branchId` alias.
const branchFilterSchema = { branchIds: z.string().optional(), branchId: uuidSchema.optional() };
// 8.5.1 settlement: money is in the row's own currency, null = not known (never 0).
const manualRefundSchema = z.object({ amount: z.number(), refundedAt: ymdSchema });
const settlementRowSchema = z.object({
  kind: z.enum(['LEGACY', 'NEW']),
  source: z.enum(LEGACY_CHARGE_SOURCES).nullable().describe('ADMIN only, otherwise null'),
  branchId: uuidSchema.nullable(),
  reservationId: uuidSchema.nullable(),
  reservationCode: z.string().nullable(),
  reservedDate: ymdSchema.nullable(),
  settlementDate: ymdSchema.describe('What from/to filter on: visit date, or the KST payment date while no visit date is known'),
  chargedAt: z.string(),
  refundedAt: z.string().nullable(),
  captureReason: z.string().nullable(),
  currency: z.string(),
  captured: z.number(),
  refunded: z.number(),
  fee: z.number().nullable(),
  feeReturned: z.number(),
  feeBearer: z.enum(FEE_BEARERS),
  branchPaid: z.boolean().describe('HQ already paid the branch the full charge: only the fee is still owed. Always false for NEW'),
  refundPending: z.boolean().describe('Refund to the guest still to come: settled as if already refunded. False once fully refunded, always false for NEW'),
  finalFee: z.number().nullable().describe('The fee counted in the totals, whoever bears it: `fee` less the part returned or, for a pending refund, still to be returned. null = unknown, 0 when excluded'),
  payToBranch: z.number().nullable().describe('What HQ still pays the branch; null while a fee the branch bears is unknown'),
  dueFromBranch: z.number().nullable().describe('What the branch pays HQ; null while a fee the branch bears is unknown'),
  chargeId: uuidSchema.nullable().describe('LEGACY only'),
  mapping: z.enum(['LINKED', 'MANUAL', 'UNMAPPED', 'EXCLUDED']).nullable().describe('LEGACY only'),
  customerName: z.string().nullable().describe('LEGACY, ADMIN only'),
  customerEmail: z.string().nullable().describe('LEGACY, ADMIN only'),
  pax: z.number().int().nullable().describe('LEGACY typed-in party size, ADMIN only'),
  note: z.string().nullable().describe('LEGACY, ADMIN only'),
  manualRefund: manualRefundSchema.nullable().describe('LEGACY refund made outside the provider (already in `refunded`), ADMIN only'),
});
// 8.5.2 monthly statements. KRW values are whole won.
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
const ratesSchema = z.record(z.string(), z.number());
const settlementAmountsSchema = z.array(z.object({ currency: z.string(), payToBranch: z.number(), dueFromBranch: z.number() }));
const statementHeadSchema = z.object({
  id: uuidSchema,
  branchId: uuidSchema,
  branchNameKo: z.string(),
  month: monthSchema,
  status: z.enum(SETTLEMENT_STATUSES),
  rates: ratesSchema.describe('KRW for one unit of each currency'),
  rateDate: ymdSchema,
  amounts: settlementAmountsSchema,
  payToBranchKrw: z.number().int(),
  dueFromBranchKrw: z.number().int(),
  confirmedAt: z.string(),
  confirmedByName: z.string().nullable(),
  paidOn: ymdSchema.nullable(),
  paidNote: z.string().nullable().describe('ADMIN only, otherwise null'),
});
const statementSchema = statementHeadSchema.extend({
  items: z.array(
    z.object({
      kind: z.enum(SETTLEMENT_ITEM_KINDS),
      originMonth: monthSchema,
      reservationCode: z.string().nullable(),
      visitDate: ymdSchema.nullable(),
      chargedAt: z.string(),
      refundedAt: z.string().nullable(),
      currency: z.string(),
      captured: z.number(),
      refunded: z.number(),
      fee: z.number().nullable().describe('Final fee (after the returned part); null = unknown, only when HQ bears it'),
      feeBearer: z.enum(FEE_BEARERS),
      branchPaid: z.boolean(),
      payToBranch: z.number(),
      dueFromBranch: z.number(),
      rate: z.number(),
      payToBranchKrw: z.number().int(),
      dueFromBranchKrw: z.number().int(),
    }),
  ),
});
const confirmBodySchema = z.object({
  dryRun: z.boolean().default(false),
  branchIds: z.array(uuidSchema).min(1).optional().describe('Omitted = every branch. Months already confirmed for a branch are skipped'),
  months: z
    .array(
      z.object({
        month: monthSchema,
        rateDate: ymdSchema.nullable().optional().describe('Required unless dryRun'),
        rates: z
          .record(z.string().regex(/^[A-Z]{3}$/), z.number().positive().max(1_000_000).multipleOf(0.0001))
          .optional()
          .describe('KRW for one unit (also for JPY), at most 4 decimals'),
      }),
    )
    .min(1)
    .max(120)
    .optional()
    .describe('Required unless dryRun; omitted = every ended month still open that has an amount'),
  expected: z
    .array(z.object({ month: monthSchema, branchId: uuidSchema, payToBranchKrw: z.number().int(), dueFromBranchKrw: z.number().int() }))
    .optional()
    .describe('The previewed items. Anything missing, extra or different now is a 409 SETTLEMENT_CHANGED. Ignored with dryRun'),
});
const confirmResultSchema = z.object({
  months: z.array(
    z.object({
      month: monthSchema,
      currencies: z.array(z.string()).describe('Currencies that need a rate'),
      rateDate: ymdSchema.nullable(),
      rates: ratesSchema,
      unmappedCount: z.number().int(),
    }),
  ),
  items: z.array(
    z.object({
      month: monthSchema,
      branchId: uuidSchema,
      branchNameKo: z.string(),
      status: z.enum(['READY', 'BLOCKED', 'CONFIRMED']),
      amounts: settlementAmountsSchema,
      payToBranchKrw: z.number().int().nullable(),
      dueFromBranchKrw: z.number().int().nullable(),
      count: z.number().int(),
      adjustmentCount: z.number().int(),
      blockers: z.array(z.object({ reason: z.enum(['FEE_UNKNOWN', 'REFUND_PENDING']), reservationCode: z.string().nullable(), chargeId: uuidSchema.nullable() })),
    }),
  ),
});
const settlementMonthsSchema = z.object({
  unmappedTotal: z.number().int().nullable().describe('ADMIN only, otherwise null'),
  months: z
    .array(
      z.object({
        month: monthSchema,
        payments: z.number().int().describe('Deposit charges by settlement date, without excluded ones; ADMIN also counts those without a branch'),
        unmapped: z.number().int().nullable().describe('Charges without a branch, by settlement date; ADMIN only, otherwise null'),
        unconfirmed: z.number().int().describe('Branches a confirm preview of this month lists, blocked ones too; 0 until the month has ended'),
        confirmed: z.number().int().describe('Branches with a CONFIRMED statement'),
        paid: z.number().int().describe('Branches with a PAID statement'),
        ended: z.boolean(),
      }),
    )
    .describe('First month with a payment or statement to the current KST month, no gaps; later months only while they have charges without a branch'),
});
const reasonBodySchema = z.object({ reason: z.string().trim().min(1).max(500) });
const settlementsSchema = z.object({
  period: z.object({ from: ymdSchema, to: ymdSchema }),
  branches: z.array(
    z.object({
      branchId: uuidSchema.nullable(),
      branchNameKo: z.string(),
      totals: z.array(
        z.object({
          currency: z.string(),
          count: z.number().int(),
          captured: z.number(),
          refunded: z.number(),
          fee: z.number().describe('Final fee borne by the branch (fee - feeReturned; the expected one while refundPending)'),
          hqFee: z.number().describe('Final fee borne by HQ, known fees only'),
          payToBranch: z.number(),
          dueFromBranch: z.number().describe('Never offset against payToBranch'),
          feeUnknownCount: z.number().int(),
        }),
      ),
    }),
  ),
  rows: z.array(settlementRowSchema),
  statements: z.array(statementHeadSchema.extend({ changedCount: z.number().int().describe('Charges whose amount changed since; adjusted in the next statement') })),
  pendingAdjustments: z
    .array(z.object({ month: monthSchema, branchId: uuidSchema, count: z.number().int() }))
    .describe('Earlier-month adjustments a confirmation of `month` would include, blocked ones too. `month` is the last ended month when from/to contains all of it, else the one whole ended month from/to is; otherwise empty'),
  unmapped: z
    .object({ total: z.number().int(), inPeriod: z.number().int().describe('Those with a settlement date inside from/to, whatever the branch filter'), years: z.array(z.object({ year: z.number().int(), count: z.number().int() })) })
    .nullable()
    .describe('Every charge without a branch, whatever the period; ADMIN only'),
});
const noteSchema = z.string().trim().max(1000).nullable().optional();
// Valid in every state; a field left out keeps its stored value.
const chargeCommonSchema = {
  manualRefund: z
    .object({ amount: z.number().positive().max(9_999_999_999).multipleOf(0.01), refundedAt: ymdSchema })
    .nullable()
    .optional(),
  feeBearer: z.enum(FEE_BEARERS).optional(),
  branchPaid: z.boolean().optional(),
  refundPending: z.boolean().optional().describe('true needs money left to refund and branchPaid false'),
  fee: z.number().min(0).multipleOf(0.01).nullable().optional().describe('Eximbay charges only, at most the charged amount; null = unknown'),
};
const chargeMappingSchema = z.discriminatedUnion('mapping', [
  z.object({ mapping: z.literal('LINKED'), reservationId: uuidSchema, note: noteSchema, ...chargeCommonSchema }),
  z.object({
    mapping: z.literal('MANUAL'),
    branchId: uuidSchema,
    customerName: z.string().trim().max(200).nullable().optional(),
    visitDate: ymdSchema.nullable().optional(),
    pax: z.number().int().min(1).max(100).nullable().optional(),
    note: noteSchema,
    ...chargeCommonSchema,
  }),
  z.object({ mapping: z.literal('EXCLUDED'), note: z.string().trim().min(1).max(1000), ...chargeCommonSchema }),
  z.object({ mapping: z.literal('UNMAPPED'), ...chargeCommonSchema }),
]);
const userIdParams = z.object({ id: uuidSchema });
// Branch links are rendered as href/iframe src on the booking site: https only.
const httpsUrlSchema = z.url({ protocol: /^https$/ }).max(500);
const partialI18nSchema = z.object({
  en: z.string().max(500).optional(),
  ko: z.string().max(500).optional(),
  ja: z.string().max(500).optional(),
  zh: z.string().max(500).optional(),
});
// Booking rules shared by every branch (ADMIN only).
const bookingPolicySchema = z.object({
  bookingCutoffHours: z.number().int().min(0).max(720),
  modifyCutoffMinutes: z.number().int().min(0).max(43_200),
  cancelCutoffMinutes: z.number().int().min(0).max(43_200),
  maxAdvanceDays: z.number().int().min(1).max(30),
  // Full table, ascending by minPax without overlap (gaps = no deposit). Ranges and order are checked by
  // updateBookingPolicy so a bad table answers details.reason DEPOSIT_TIERS_INVALID.
  depositTiers: z
    .array(z.object({ minPax: z.number(), maxPax: z.number(), amountUsd: z.number() }))
    .describe(
      'Deposit tiers, sorted by minPax. PATCH replaces the whole table: 0-20 rows of integers, 1 <= minPax <= maxPax <= 79, amountUsd 1-10000, ascending without overlap (gaps = no deposit); otherwise 400 VALIDATION_ERROR with details.reason DEPOSIT_TIERS_INVALID (and details.row, 0-based, when one row is at fault).',
    ),
});
const branchPatchSchema = z.object({
  nameI18n: z
    .object({
      en: z.string().min(1).max(100),
      ko: z.string().min(1).max(100),
      ja: z.string().max(100).optional(),
      zh: z.string().max(100).optional(),
    })
    .optional(),
  address: z.string().max(300).optional(),
  googleMapLink: httpsUrlSchema.nullable().optional(),
  googleMapEmbedUrl: httpsUrlSchema.nullable().optional(),
  descriptionI18n: partialI18nSchema.optional(),
  promoTextI18n: partialI18nSchema.nullable().optional(),
  isNew: z.boolean().optional(),
  maxPax: z.number().int().min(0).max(79).optional(),
  bookingMode: z.enum(['ONLINE', 'WALK_IN_ONLY', 'HIDDEN']).optional(),
  telegramChatId: z.string().trim().min(1).max(64).nullable().optional(),
});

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

  app.post(
    '/api/v1/admin/branches',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Create a branch with default 7-day hours and 10-minute slots (ADMIN)',
        body: z.object({
          slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(50),
          nameI18n: z.object({
            en: z.string().min(1).max(100),
            ko: z.string().min(1).max(100),
            ja: z.string().max(100).optional(),
            zh: z.string().max(100).optional(),
          }),
          address: z.string().max(300).optional(),
          googleMapLink: httpsUrlSchema.nullable().optional(),
          maxPax: z.number().int().min(0).max(79).optional(),
          bookingMode: z.enum(['ONLINE', 'WALK_IN_ONLY', 'HIDDEN']).optional(),
        }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await createAdminBranch(opts.db!, principal, req.body, opts.clock, opts.eventBus);
      return reply.status(201).send({ data });
    },
  );

  // Booking-site display switches (the console's branch tab; the booking site reads the public one).
  const siteSettingsSchema = z.object({ allLocationsMap: z.boolean() });
  app.get(
    '/api/v1/public/site-settings',
    {
      schema: {
        tags: ['public'],
        summary: 'Booking-site display switches (all-branches map on Step 1)',
        response: { 200: z.object({ data: siteSettingsSchema }) },
      },
    },
    async () => {
      if (!opts.db) throw new Error('Database not configured');
      return { data: await getSiteSettings(opts.db) };
    },
  );
  app.patch(
    '/api/v1/admin/site-settings',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Switch a booking-site display option on or off (ADMIN)',
        body: siteSettingsSchema,
        response: { 200: z.object({ data: siteSettingsSchema }) },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await setAllLocationsMap(opts.db!, principal, req.body.allLocationsMap, opts.clock) };
    },
  );

  app.get(
    '/api/v1/public/booking-policy',
    {
      schema: {
        tags: ['public'],
        summary: 'Booking rules shared by every branch (cutoffs, booking window and deposit tiers)',
        response: { 200: z.object({ data: bookingPolicySchema }) },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.publicBookingPolicyIp, req.ip, reply);
      if (!opts.db) throw new Error('Database not configured');
      return { data: await getBookingPolicy(opts.db) };
    },
  );
  app.patch(
    '/api/v1/admin/booking-policy',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update the booking rules shared by every branch; at most 21 days while PayPal is on (ADMIN)',
        body: bookingPolicySchema.partial(),
        response: { 200: z.object({ data: bookingPolicySchema }) },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await updateBookingPolicy(opts.db!, principal, req.body, opts.clock, opts.eventBus) };
    },
  );

  app.patch(
    '/api/v1/admin/branches/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update branch settings/policies (MANAGER+, telegramChatId ADMIN only)',
        params: z.object({ id: uuidSchema }),
        body: branchPatchSchema,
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
    '/api/v1/admin/branches/order',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Set the booking-site branch order: every branch id once, in the new order (ADMIN)',
        body: z.object({ branchIds: z.array(uuidSchema).min(1).max(999) }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await reorderAdminBranches(opts.db!, principal, req.body.branchIds, opts.clock) };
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

  app.get(
    '/api/v1/admin/slots/effective',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Effective slot capacity and booked teams per branch/date (max 42 days)',
        querystring: z.object({ ...branchFilterSchema, dateFrom: ymdSchema, dateTo: ymdSchema }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const { dateFrom, dateTo, branchIds, branchId } = req.query;
      const data = await getEffectiveSlots(
        opts.db!,
        principal,
        { dateFrom, dateTo, ...(branchIds ? { branchIds } : {}), ...(branchId ? { branchId } : {}) },
        opts.clock,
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
        summary: 'Create a manual mail template (ADMIN)',
        body: z.object({
          name: z.string().min(1).max(120),
          subject: z.string().min(1).max(200),
          bodyHtml: z.string().min(1).max(TEMPLATE_BODY_MAX),
          requiresAltBranch: z.boolean().default(false),
          isActive: z.boolean().default(true),
        }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await createMailTemplate(opts.db!, principal, req.body);
      return reply.status(201).send({ data });
    },
  );

  app.post(
    '/api/v1/admin/mail-templates/preview',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Render a draft manual template with sample data (no send, no write)',
        body: z.object({
          subject: z.string().max(200),
          bodyHtml: z.string().max(TEMPLATE_BODY_MAX),
          systemCode: z.enum(SYSTEM_EMAIL_TEMPLATE_CODES).optional(),
        }),
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await previewMailTemplate(opts.db!, opts.clock, opts.bookingOrigin ?? '', req.body);
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/mail-templates/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update a manual mail template (ADMIN)',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          name: z.string().min(1).max(120).optional(),
          subject: z.string().min(1).max(200).optional(),
          bodyHtml: z.string().min(1).max(TEMPLATE_BODY_MAX).optional(),
          requiresAltBranch: z.boolean().optional(),
          isActive: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await updateMailTemplate(
        opts.db!,
        principal,
        req.params.id,
        {
          ...(req.body.name ? { name: req.body.name } : {}),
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
        summary: 'Delete a manual mail template (ADMIN)',
        params: z.object({ id: uuidSchema }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      await deleteMailTemplate(opts.db!, principal, req.params.id);
      return reply.status(204).send(null);
    },
  );

  // Editor preset blocks: editable HTML (details table, manage button) shared with the automatic mail defaults.
  app.get(
    '/api/v1/admin/mail-template-presets',
    { schema: { tags: ['Admin Operations'], summary: 'List editor preset blocks (editable HTML with variables)' } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = Object.entries(MAIL_TEMPLATE_PRESETS).map(([key, p]) => ({ key, name: p.name, html: p.html }));
      return { data };
    },
  );

  // 8.1.1 System (automatic) mail templates: edit only (no create/delete)
  app.get(
    '/api/v1/admin/system-mail-templates',
    { schema: { tags: ['Admin Operations'], summary: 'List automatic mail templates (code default or admin override)' } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const data = await listSystemMailTemplates(opts.db!);
      return { data };
    },
  );

  app.put(
    '/api/v1/admin/system-mail-templates/:code',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Save the subject/body and on/off switch of an automatic mail template (ADMIN)',
        params: z.object({ code: z.enum(SYSTEM_EMAIL_TEMPLATE_CODES) }),
        body: z.object({
          subject: z.string().min(1).max(200),
          bodyHtml: z.string().min(1).max(TEMPLATE_BODY_MAX),
          // false = this automatic mail is not sent (console switch); omitted = unchanged.
          isActive: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await updateSystemMailTemplate(opts.db!, principal, req.params.code, req.body, opts.clock);
      return { data };
    },
  );

  // 8.1.2 Shared mail signature: [[signature]] in any template body (manual and automatic) is replaced by it as is.
  const mailSignatureSchema = z.object({ data: z.object({ bodyHtml: z.string(), updatedAt: z.string().nullable() }) });
  app.get(
    '/api/v1/admin/mail-signature',
    { schema: { tags: ['Admin Operations'], summary: 'Get the shared mail signature HTML', response: { 200: mailSignatureSchema } } },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      return { data: await getMailSignature(opts.db!) };
    },
  );

  app.put(
    '/api/v1/admin/mail-signature',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Save the shared mail signature HTML (ADMIN; it is sent in automatic mails too)',
        // Empty is allowed: [[signature]] then renders nothing.
        body: z.object({ bodyHtml: z.string().max(TEMPLATE_BODY_MAX) }),
        response: { 200: mailSignatureSchema },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await updateMailSignature(opts.db!, principal, req.body.bodyHtml, opts.clock) };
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

  // 8.2 Bounced emails
  app.get(
    '/api/v1/admin/emails/bounced',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Reservations whose email bounced/failed (resolved=true → corrected) with typo suggestion',
        querystring: z.object({
          ...branchFilterSchema,
          resolved: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'VIEWER');
      const { resolved, branchIds, branchId } = req.query;
      const data = await listBouncedEmails(opts.db!, principal, {
        resolved,
        ...(branchIds ? { branchIds } : {}),
        ...(branchId ? { branchId } : {}),
      });
      return { data };
    },
  );

  // 8.3 Users & Approvals (security-rbac-and-privacy-policy.md 1.2)
  app.get(
    '/api/v1/admin/users',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'List admin users and branch permissions (ADMIN)',
        querystring: z.object({ approvalStatus: approvalStatusSchema.optional() }),
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await listAdminUsers(
        opts.db!,
        req.query.approvalStatus ? { approvalStatus: req.query.approvalStatus } : {},
      );
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/users',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Pre-register an admin user (immediately APPROVED, ADMIN)',
        body: z.object({
          email: z.email().max(254),
          name: z.string().trim().min(1).max(100),
          role: roleSchema,
          branchIds: z.array(uuidSchema).default([]),
          allBranches: z.boolean().optional(),
        }),
      },
    },
    async (req, reply) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const { allBranches, ...rest } = req.body;
      const data = await createAdminUser(
        opts.db!,
        principal,
        { ...rest, ...(allBranches ? { allBranches } : {}) },
        opts.clock,
        opts.eventBus,
      );
      return reply.status(201).send({ data });
    },
  );

  app.post(
    '/api/v1/admin/users/:id/approve',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Approve a PENDING/REJECTED user with role and branches (REJECTED requires reason, ADMIN)',
        params: userIdParams,
        body: z.object({
          role: roleSchema.default('VIEWER'),
          branchIds: z.array(uuidSchema).default([]),
          allBranches: z.boolean().optional(),
          reason: z.string().trim().max(500).optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      // MANAGER/VIEWER must get branch access at approval (ADMIN implicitly covers every branch).
      if (req.body.role !== 'ADMIN' && !req.body.allBranches && !req.body.branchIds.length) {
        throw new ValidationError('Select branchIds or allBranches for a MANAGER/VIEWER approval.', {
          field: 'branchIds',
        });
      }
      const data = await changeAdminUser(
        opts.db!,
        principal,
        req.params.id,
        {
          approvalStatus: 'APPROVED',
          role: req.body.role,
          branchIds: req.body.branchIds,
          ...(req.body.allBranches ? { allBranches: true } : {}),
          reason: req.body.reason ?? null,
          allowedFrom: ['PENDING', 'REJECTED'],
          reasonRequiredFor: ['REJECTED->APPROVED'],
        },
        opts.clock,
        opts.eventBus,
      );
      await alertAdminUserDecision(opts.db!, opts.notifications?.outbox, data, principal);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/users/:id/reject',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Reject a PENDING signup (reason ≥ 5 chars, internal only, ADMIN)',
        params: userIdParams,
        body: z.object({ reason: z.string().trim().min(5).max(500) }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await changeAdminUser(
        opts.db!,
        principal,
        req.params.id,
        { approvalStatus: 'REJECTED', reason: req.body.reason },
        opts.clock,
        opts.eventBus,
      );
      await alertAdminUserDecision(opts.db!, opts.notifications?.outbox, data, principal);
      return { data };
    },
  );

  app.post(
    '/api/v1/admin/users/:id/reopen',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Reopen a REJECTED user for review → PENDING (reason required, ADMIN)',
        params: userIdParams,
        body: z.object({ reason: z.string().trim().min(1).max(500) }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await changeAdminUser(
        opts.db!,
        principal,
        req.params.id,
        { approvalStatus: 'PENDING', reason: req.body.reason },
        opts.clock,
        opts.eventBus,
      );
      return { data };
    },
  );

  app.patch(
    '/api/v1/admin/users/:id',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'Update role/branches or disable/reactivate an admin user (ADMIN)',
        params: userIdParams,
        body: z.object({
          role: roleSchema.optional(),
          // Super admin flag (role ADMIN only; super admin actor only).
          isSuperAdmin: z.boolean().optional(),
          // Approve/reject/reopen use their own endpoints; PATCH only disables or reactivates.
          approvalStatus: z.enum(['APPROVED', 'DISABLED']).optional(),
          reason: z.string().trim().max(500).nullable().optional(),
          branchIds: z.array(uuidSchema).optional(),
          allBranches: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const data = await changeAdminUser(
        opts.db!,
        principal,
        req.params.id,
        {
          ...(req.body.role ? { role: req.body.role } : {}),
          ...(req.body.isSuperAdmin !== undefined ? { isSuperAdmin: req.body.isSuperAdmin } : {}),
          ...(req.body.approvalStatus ? { approvalStatus: req.body.approvalStatus } : {}),
          ...(req.body.branchIds ? { branchIds: req.body.branchIds } : {}),
          ...(req.body.allBranches ? { allBranches: true } : {}),
          reason: req.body.reason ?? null,
          // APPROVED here only means reactivation (DISABLED -> APPROVED), which needs a reason.
          ...(req.body.approvalStatus === 'APPROVED' ? { allowedFrom: ['DISABLED' as const] } : {}),
          ...(req.body.approvalStatus === 'DISABLED' ? { allowedFrom: ['APPROVED' as const] } : {}),
          reasonRequiredFor: ['DISABLED->APPROVED'],
        },
        opts.clock,
        opts.eventBus,
      );
      return { ok: true, data };
    },
  );

  // 8.4 Activity Logs
  app.get(
    '/api/v1/admin/activity-logs',
    {
      schema: {
        tags: ['Admin Operations'],
        summary: 'List paginated audit activity logs with filters (ADMIN)',
        querystring: z.object({
          action: z.string().max(64).optional(),
          actorType: z.enum(['ADMIN', 'GUEST', 'SYSTEM', 'WEBHOOK']).optional(),
          actorId: uuidSchema.optional(),
          targetType: z.string().max(64).optional(),
          targetId: z.string().max(200).optional(),
          status: z.enum(['SUCCESS', 'FAILURE']).optional(),
          search: z.string().trim().min(1).max(200).optional(),
          dateFrom: ymdSchema.optional(),
          dateTo: ymdSchema.optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const { page, pageSize, ...filters } = req.query;
      const defined = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined));
      return listActivityLogs(opts.db!, { ...defined, page, pageSize });
    },
  );

  // 8.6 Legacy migration upload (super admin only, data-model.md 8.4). The CSV stays in memory and is never logged.
  app.post(
    '/api/v1/admin/migration/reservations',
    {
      // A few thousand legacy rows are ~1-2 MB; 10 MB leaves headroom (default limit is 1 MB).
      bodyLimit: 10 * 1024 * 1024,
      schema: {
        tags: ['Admin Operations'],
        summary: 'Import the legacy GAS reservation sheet CSV: preview (rolled back) or apply (super admin)',
        body: z.object({
          mode: z.enum(['preview', 'apply']),
          csv: z.string(),
          // KRW per 1 USD; required for apply when deposit_amount >= 1000 rows (KRW suspects) exist.
          krwPerUsd: z.number().positive().finite().optional(),
          // Party size per legacy id for rows whose pax holds a phone number (report paxNeedsInput).
          paxOverrides: z.record(z.string(), z.number().int().min(1).max(100)).optional(),
        }),
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      assertSuperAdmin(principal);
      const { csv, mode, krwPerUsd, paxOverrides } = req.body;
      const data = await importLegacyReservationsCsv(opts.db!, principal, csv, mode, krwPerUsd, paxOverrides, opts.notifications);
      return { data };
    },
  );

  // 8.5 Analytics
  {
    app.get(
      '/api/v1/admin/analytics/overview',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Reservation analytics overview: booking/no-show/cancel rates, trend (max 366 days)',
          querystring: z.object({
            ...branchFilterSchema,
            dateFrom: ymdSchema,
            dateTo: ymdSchema,
            groupBy: z.enum(['day', 'week', 'month']).default('day'),
          }),
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
        const { dateFrom, dateTo, groupBy, branchIds, branchId } = req.query;
        const data = await getAdminAnalytics(
          opts.db!,
          principal,
          {
            dateFrom,
            dateTo,
            groupBy,
            ...(branchIds ? { branchIds } : {}),
            ...(branchId ? { branchId } : {}),
          },
          opts.clock,
        );
        return { data };
      },
    );

    // 8.5.1 Settlement by branch
    app.get(
      '/api/v1/admin/settlements',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Deposit settlement by branch: legacy and new charges by visit date (KST, max 3660 days)',
          querystring: z.object({ ...branchFilterSchema, from: ymdSchema, to: ymdSchema }),
          response: { 200: z.object({ data: settlementsSchema }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
        return { data: await getSettlementOverview(opts.db!, principal, req.query, opts.clock) };
      },
    );
    app.patch(
      '/api/v1/admin/settlements/charges/:chargeId',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Map a legacy charge to a reservation or branch, or exclude it (ADMIN)',
          params: z.object({ chargeId: uuidSchema }),
          body: chargeMappingSchema,
          response: { 200: z.object({ data: settlementRowSchema }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
        return { data: await mapSettlementCharge(opts.db!, principal, req.params.chargeId, req.body, opts.clock) };
      },
    );

    // 8.5.2 Monthly confirmation, statements and payment
    app.get(
      '/api/v1/admin/settlements/months',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Settlement state of every month, for the month board',
          response: { 200: z.object({ data: settlementMonthsSchema }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
        return { data: await getSettlementMonths(opts.db!, principal, opts.clock) };
      },
    );
    app.post(
      '/api/v1/admin/settlements/confirm',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Confirm ended months per branch, all or nothing; dryRun previews (ADMIN)',
          body: confirmBodySchema,
          response: { 200: z.object({ data: confirmResultSchema }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
        return { data: await confirmSettlements(opts.db!, principal, req.body, opts.clock) };
      },
    );
    app.get(
      '/api/v1/admin/settlements/statements',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Confirmed and paid statements with their frozen lines',
          querystring: z.object({ ...branchFilterSchema, from: monthSchema, to: monthSchema }),
          response: { 200: z.object({ data: z.array(statementSchema) }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
        return { data: await getStatements(opts.db!, principal, req.query) };
      },
    );
    const statementIdsSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) });
    app.post(
      '/api/v1/admin/settlements/statements/pay',
      {
        schema: {
          tags: ['Admin Operations'],
          summary: 'Mark confirmed statements as paid, all or none (ADMIN)',
          body: statementIdsSchema.extend({ paidOn: ymdSchema, note: z.string().trim().max(500).nullable().optional() }),
          response: { 200: z.object({ data: z.array(statementSchema) }) },
        },
      },
      async (req) => {
        const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
        const { ids, ...action } = req.body;
        return { data: await changeStatements(opts.db!, principal, ids, { type: 'pay', ...action }, opts.clock) };
      },
    );
    for (const [type, summary] of [
      ['unpay', 'Undo the paid mark, all or none (ADMIN)'],
      ['cancel', 'Cancel confirmed statements, all or none (ADMIN)'],
    ] as const) {
      app.post(
        `/api/v1/admin/settlements/statements/${type}`,
        {
          schema: {
            tags: ['Admin Operations'],
            summary,
            body: statementIdsSchema.extend(reasonBodySchema.shape),
            response: { 200: z.object({ data: z.array(statementSchema) }) },
          },
        },
        async (req) => {
          const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
          const { ids, ...action } = req.body;
          return { data: await changeStatements(opts.db!, principal, ids, { type, ...action }, opts.clock) };
        },
      );
    }
  }
};
