import { z } from 'zod';
import {
  EMAIL_LOG_STATUSES,
  OUTBOX_JOB_STATUSES,
  PAYMENT_JOB_TYPES,
  TELEGRAM_LOG_STATUSES,
  TELEGRAM_TARGET_TYPES,
} from '../../infra/db/schema/notifications.js';
import { DEPOSIT_STATUSES, DISPLAY_STATUSES, STAFF_VISIBLE_STATUSES } from '../../infra/db/schema/reservations.js';

const ymdSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmmSchema = z.string().regex(/^\d{2}:\d{2}$/);
const uuidSchema = z.uuid();

export const reservationIdParamsSchema = z.object({
  id: uuidSchema,
});

export const adminListReservationsQuerySchema = z.object({
  branchIds: z.string().optional(),
  branchId: uuidSchema.optional(),
  dateType: z.enum(['reserved', 'created']).default('reserved'),
  dateFrom: ymdSchema.optional(),
  dateTo: ymdSchema.optional(),
  // CSV of CONFIRMED,VISITED,NO_SHOW,CANCELLED (default all). CONFIRMED = before visit + 10 min, VISITED = after
  // (still CONFIRMED in DB). PENDING_PAYMENT/EXPIRED are ignored.
  status: z.string().optional(),
  depositStatus: z.string().optional(),
  search: z.string().max(120).optional(),
  unreadOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  duplicatesOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  emailBounceStatus: z.enum(['BOUNCED', 'CORRECTED', 'NONE']).optional(),
  // CSV of PENDING,SENT,PARTIAL_FAILED,FAILED,SKIPPED (derived like the row's telegramStatus).
  telegramStatus: z.string().optional(),
  // true = CONFIRMED reservations waiting for the guest's answer to a branch-change mail (transferRequestedAt set).
  transferRequested: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  sortBy: z.enum(['reservedAt', 'createdAt', 'pax']).default('reservedAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const adminCalendarQuerySchema = z.object({
  view: z.enum(['month', 'week', 'day']).default('month'),
  dateFrom: ymdSchema,
  dateTo: ymdSchema,
  branchIds: z.string().optional(),
  branchId: uuidSchema.optional(),
  // CSV of CONFIRMED,VISITED,NO_SHOW,CANCELLED (default CONFIRMED,VISITED,NO_SHOW); same semantics as the list.
  status: z.string().optional(),
});

export const transferSummarySchema = z.object({
  id: uuidSchema,
  reservationCode: z.string(),
  branchId: uuidSchema,
  branchNameKo: z.string(),
});

export const adminReservationSummarySchema = z.object({
  id: uuidSchema,
  reservationCode: z.string(),
  branchId: uuidSchema,
  branchNameKo: z.string(),
  reservedDate: ymdSchema,
  slotTime: hhmmSchema,
  pax: z.number().int(),
  guestName: z.string(),
  guestEmail: z.string(),
  guestPhone: z.string(),
  guestCountryCode: z.string(),
  // PENDING_PAYMENT / EXPIRED are never returned to staff (404 / filtered out).
  status: z.enum(STAFF_VISIBLE_STATUSES),
  // VISITED (방문완료) = CONFIRMED whose visit time + 10 min has passed; display only, status stays CONFIRMED.
  displayStatus: z.enum(DISPLAY_STATUSES),
  depositStatus: z.enum(DEPOSIT_STATUSES),
  totalAuthorizedAmountUsd: z.number(),
  depositAmountUsd: z.number(),
  // DEPOSIT_PENDING only: pay by this time or the reservation is auto-cancelled (payment-and-deposit-policy.md 3.6).
  depositDueAt: z.string().nullable(),
  depositCapturedAmountUsd: z.number().nullable(),
  depositExpiresAt: z.string().nullable(),
  isRead: z.boolean(),
  isDuplicateSuspect: z.boolean(),
  emailBounceStatus: z.enum(['NONE', 'BOUNCED', 'CORRECTED']),
  telegramStatus: z.enum(['PENDING', 'SENT', 'PARTIAL_FAILED', 'FAILED', 'SKIPPED']),
  telegramLastSentAt: z.string().nullable(),
  /** When staff mailed a branch-change request (requiresAltBranch template); null when none is open. */
  transferRequestedAt: z.string().nullable(),
  /** Korean name of the branch offered in that mail; null when none is open or the branch was not recorded. */
  transferRequestedBranchNameKo: z.string().nullable(),
  /** Party increase waiting for the guest's deposit (staff request or the guest's own checkout); pax applies on payment. */
  // cancelsIfUnpaid: the deadline cancels the whole reservation (unpaid owed deposit the auto-cancel job handles); false: it just ends.
  pendingPaxChange: z.object({ pax: z.number().int(), depositAmountUsd: z.number(), expiresAt: z.string(), cancelsIfUnpaid: z.boolean() }).nullable(),
  version: z.number().int(),
  notes: z.string().nullable(),
  /** Branch promotion (English) the guest booked with; null when none applied. */
  promoText: z.string().nullable(),
  internalNotes: z.string().nullable(),
  privateNotes: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const adminReservationDetailSchema = adminReservationSummarySchema.extend({
  suggestedEmail: z.string().nullable(),
  transferredFrom: transferSummarySchema.nullable(),
  transferredTo: transferSummarySchema.nullable(),
  // `provider` (which provider took the deposit) is ADMIN only, null for other roles; `cardBrand`/`cardLast4` are the masked card.
  payments: z.array(z.record(z.string(), z.unknown())),
  // Deposit (PG) outbox jobs, newest first. Console shows [재시도] only when one is DEAD.
  depositJobs: z.array(
    z.object({
      id: z.string(),
      paymentId: z.string().nullable(),
      paymentJobType: z.enum(PAYMENT_JOB_TYPES),
      status: z.enum(OUTBOX_JOB_STATUSES),
      attempts: z.number().int(),
      nextAttemptAt: z.string(),
      lastError: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
  lastEmailSentAt: z.string().nullable(),
  lastTelegramSentAt: z.string().nullable(),
  branchTelegramChannelUnset: z.boolean(),
  // Every role gets the summary fields; the optional detail fields are sent to the super admin
  // (admin_users.is_super_admin) only and omitted for everyone else.
  emailLogs: z.array(
    z.object({
      id: z.string(),
      templateId: z.string().nullable(),
      systemTemplateCode: z.string().nullable(),
      // Alternative branch offered by a requiresAltBranch template (the console shows its name); null otherwise.
      altBranchId: z.string().nullable(),
      recipientEmail: z.string().optional(),
      subject: z.string().optional(),
      provider: z.string().nullable().optional(),
      providerMessageId: z.string().nullable().optional(),
      status: z.enum(EMAIL_LOG_STATUSES),
      // Full provider error/bounce reason, capped at 8KB with a `…[truncated N chars]` marker.
      errorMessage: z.string().nullable().optional(),
      sentAt: z.string().nullable(),
      bouncedAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  // Super admin only; [] for everyone else.
  telegramLogs: z.array(
    z.object({
      id: z.string(),
      targetType: z.enum(TELEGRAM_TARGET_TYPES),
      eventType: z.string(),
      status: z.enum(TELEGRAM_LOG_STATUSES),
      errorMessage: z.string().nullable(),
      sentAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});

export const adminListReservationsResponseSchema = z.object({
  data: z.array(adminReservationSummarySchema),
  meta: z.object({
    page: z.number().int(),
    pageSize: z.number().int(),
    total: z.number().int(),
    totalPages: z.number().int(),
    duplicateCount: z.number().int(),
    bouncedCount: z.number().int(),
  }),
});

export const adminDuplicateGroupsQuerySchema = z.object({
  branchIds: z.string().optional(),
  branchId: uuidSchema.optional(),
});

export const adminDuplicateGroupsResponseSchema = z.object({
  data: z.array(
    z.object({
      key: z.string(),
      matchedEmails: z.array(z.string()),
      matchedPhones: z.array(z.string()),
      reservations: z.array(adminReservationSummarySchema),
    }),
  ),
});

export const adminReservationDetailResponseSchema = z.object({
  data: adminReservationDetailSchema,
});

export const adminCalendarResponseSchema = z.object({
  data: z.object({
    view: z.enum(['month', 'week', 'day']),
    dateFrom: ymdSchema,
    dateTo: ymdSchema,
    days: z.array(z.record(z.string(), z.unknown())),
  }),
});

export const adminCreateReservationBodySchema = z.object({
  branchId: uuidSchema,
  reservedDate: ymdSchema,
  slotTime: hhmmSchema,
  pax: z.number().int().min(1).max(100),
  guestName: z.string().min(2).max(80),
  guestEmail: z.email().max(255),
  guestPhone: z.string().min(7).max(20),
  internalNotes: z.string().max(1000).nullable().optional(),
  privateNotes: z.string().max(1000).nullable().optional(),
  allowOverbooking: z.boolean().default(false),
  reason: z.string().max(500).nullable().optional(),
});

export const adminUpdateReservationBodySchema = z
  .object({
    version: z.number().int().min(1),
    reservedDate: ymdSchema.optional(),
    slotTime: hhmmSchema.optional(),
    pax: z.number().int().min(1).max(100).optional(),
    guestName: z.string().min(2).max(80).optional(),
    guestPhone: z.string().min(7).max(20).optional(),
    internalNotes: z.string().max(1000).nullable().optional(),
    privateNotes: z.string().max(1000).nullable().optional(),
    allowOverbooking: z.boolean().default(false),
    reason: z.string().max(500).nullable().optional(),
    // Explicitly capture forbidden fields so we return 400 VALIDATION_ERROR per spec 6.6.
    branchId: z.unknown().optional(),
    notes: z.unknown().optional(),
  })
  .strict();

export const adminChangeStatusBodySchema = z.object({
  version: z.number().int().min(1),
  status: z.enum(['CONFIRMED', 'NO_SHOW', 'CANCELLED']),
  depositAction: z.enum(['VOID', 'CAPTURE_50', 'CAPTURE_100']).optional(),
  reason: z.string().max(500).nullable().optional(),
});

export const adminChangeStatusResponseSchema = z.object({
  data: adminReservationDetailSchema.extend({
    depositProcessing: z.enum(['COMPLETED', 'RETRYING']).optional(),
  }),
});

export const adminTransferBodySchema = z.object({
  version: z.number().int().min(1),
  targetBranchId: uuidSchema,
  reservedDate: ymdSchema.optional(),
  slotTime: hhmmSchema.optional(),
  pax: z.number().int().min(1).max(100).optional(),
  allowOverbooking: z.boolean().default(false),
  reason: z.string().trim().min(5).max(500),
});

// Same branch filter as the list (CSV, default = every branch the caller can access). Other list filters are ignored.
export const markAllReadQuerySchema = z.object({
  branchIds: z.string().optional(),
});

export const markAllReadResponseSchema = z.object({
  data: z.object({ markedCount: z.number().int() }),
});

export const markReadResponseSchema = z.object({
  data: z.object({
    reservationId: uuidSchema,
    isRead: z.literal(true),
    readAt: z.string(),
  }),
});
