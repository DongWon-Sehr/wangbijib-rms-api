import { z } from 'zod';
import { i18nTextSchema } from '../branches/schemas.js';

export const manageTokenParamsSchema = z.object({
  token: z.string().min(1),
});

export const cancelManageHeadersSchema = z.object({
  'idempotency-key': z.string().optional(),
});

const manageBranchSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  nameI18n: i18nTextSchema,
  address: z.string(),
  googleMapLink: z.string().nullable(),
  maxPax: z.number().int(),
  bookingCutoffHours: z.number().int(),
  modifyCutoffMinutes: z.number().int(),
  cancelCutoffMinutes: z.number().int(),
  maxAdvanceDays: z.number().int(),
});

const managePaymentItemSchema = z.object({
  id: z.uuid(),
  paymentKind: z.enum(['INITIAL', 'INCREMENTAL']),
  currency: z.string(),
  authorizedAmountUsd: z.number(),
  capturedAmountUsd: z.number().nullable(),
  status: z.string(),
  expiresAt: z.iso.datetime().nullable(),
});

const cancellationPreviewSchema = z.object({
  tier: z.enum(['D3_OR_EARLIER', 'D2', 'D1', 'SAME_DAY']),
  penaltyRate: z.union([z.literal(0), z.literal(50), z.literal(100)]),
  penaltyAmountUsd: z.number(),
  releaseAmountUsd: z.number(),
});

export const manageReservationDetailSchema = z.object({
  reservationCode: z.string(),
  version: z.number().int(),
  branch: manageBranchSchema,
  reservedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slotTime: z.string().regex(/^\d{2}:\d{2}$/),
  pax: z.number().int(),
  guestName: z.string(),
  guestEmail: z.string(),
  guestPhone: z.string(),
  notes: z.string().nullable(),
  /** Branch promotion (English) the guest booked with; null when none applied. */
  promoText: z.string().nullable(),
  status: z.enum(['PENDING_PAYMENT', 'CONFIRMED', 'NO_SHOW', 'CANCELLED', 'EXPIRED']),
  depositStatus: z.enum([
    'NA',
    'PENDING',
    'AUTHORIZED',
    'CAPTURED',
    'VOIDED',
    'EXPIRED',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
    'CAPTURE_DECLINED',
    'TRANSFERRED',
    'CARD_SAVED',
    'AUTH_FAILED',
    'DEPOSIT_PENDING',
  ]),
  totalAuthorizedAmountUsd: z.number(),
  // The reservation's stored deposit (reservations.deposit_amount): the amount owed while AUTH_FAILED / DEPOSIT_PENDING, 0 when none.
  depositAmountUsd: z.number(),
  depositExpiresAt: z.iso.datetime().nullable(),
  // CARD_SAVED only: when the saved card will be held, and for how much.
  depositHoldAt: z.iso.datetime().nullable(),
  // AUTH_FAILED / DEPOSIT_PENDING only: the reservation is cancelled unless the deposit is paid again before this time.
  depositRetryDeadline: z.iso.datetime().nullable(),
  /** Staff raised the party size: it applies once the guest pays newDepositAmountUsd by expiresAt (PATCH with this pax).
   * cancelsIfUnpaid: still unpaid at expiresAt, the whole reservation is auto-cancelled (an owed deposit the deadline cancels). */
  staffPaxRequest: z.object({ pax: z.number().int(), newDepositAmountUsd: z.number(), expiresAt: z.iso.datetime(), cancelsIfUnpaid: z.boolean() }).nullable(),
  depositHoldAmountUsd: z.number().nullable(),
  payments: z.array(managePaymentItemSchema),
  cancellationPreview: cancellationPreviewSchema.nullable(),
  transferredTo: z.object({ branchNameI18n: i18nTextSchema }).nullable(),
  canModify: z.boolean(),
  canCancel: z.boolean(),
  modifyCutoffAt: z.iso.datetime(),
  cancelCutoffAt: z.iso.datetime(),
});

export type ManageReservationDetail = z.infer<typeof manageReservationDetailSchema>;

export const getManageResponseSchema = z.object({
  data: manageReservationDetailSchema,
});

export const patchManageBodySchema = z.object({
  version: z.number().int().min(1),
  reservedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  slotTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  pax: z.number().int().min(1).optional(),
  notes: z.string().max(1000).nullable().optional(),
  guestEmail: z.email().optional(),
  // Used only when the change needs a new deposit hold. Default: the first enabled provider.
  paymentProvider: z.enum(['paypal', 'stripe']).optional(),
});

export type PatchManageBody = z.infer<typeof patchManageBodySchema>;

export const reauthorizationReasonSchema = z.enum(['PAX_INCREASE', 'DATE_EXPIRY', 'BOTH', 'DEPOSIT_RETRY']);
export type ReauthorizationReason = z.infer<typeof reauthorizationReasonSchema>;

// reservation-api.md 4.6: Case A (applied) | Case B (replacement deposit authorization required).
export const patchManageResponseSchema = z.object({
  data: z.discriminatedUnion('requiresAdditionalDeposit', [
    manageReservationDetailSchema.extend({
      requiresAdditionalDeposit: z.literal(false),
      manageToken: z.string().nullable(),
    }),
    z.object({
      requiresAdditionalDeposit: z.literal(true),
      reauthorizationReason: reauthorizationReasonSchema,
      reservationCode: z.string(),
      currentAuthorizedTotalUsd: z.number(),
      newDepositAmountUsd: z.number(),
      paymentExpiresAt: z.iso.datetime(),
      pendingChanges: z.object({
        reservedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        slotTime: z.string().regex(/^\d{2}:\d{2}$/),
        pax: z.number().int(),
        notes: z.string().nullable(),
      }),
      paypal: z
        .object({
          orderId: z.string(),
          currency: z.literal('USD'),
          amount: z.string(),
        })
        .nullable(),
      stripe: z
        .object({
          paymentIntentId: z.string(),
          // Lets the browser confirm the card with Stripe.js; useless without the publishable key and the card.
          clientSecret: z.string(),
          currency: z.literal('USD'),
          amount: z.string(),
          // Set when the card is only saved now (Stripe, booked before the hold window): when the hold will be placed.
          holdAt: z.iso.datetime().nullable(),
        })
        .nullable(),
    }),
  ]),
});

export type PatchManageResponse = z.infer<typeof patchManageResponseSchema>;

export const cancelManageBodySchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .optional();

export const cancelManageResponseSchema = z.object({
  data: z.object({
    reservationCode: z.string(),
    status: z.literal('CANCELLED'),
    depositStatus: z.string(),
    penaltyRate: z.union([z.literal(0), z.literal(50), z.literal(100)]),
    capturedAmountUsd: z.number(),
    releasedAmountUsd: z.number(),
    depositProcessing: z.enum(['COMPLETED', 'RETRYING']),
    cancelledAt: z.iso.datetime(),
  }),
});

export type CancelManageResponse = z.infer<typeof cancelManageResponseSchema>;

export const resendLinkBodySchema = z.object({
  guestEmail: z.email(),
  turnstileToken: z.string().trim().min(1),
});

export const resendLinkResponseSchema = z.object({
  data: z.object({
    message: z.string(),
  }),
});

export const lookupBodySchema = z.object({
  reservationCode: z.string().trim().min(1),
  guestEmail: z.email().optional(),
  guestPhone: z.string().trim().min(1).optional(),
  turnstileToken: z.string().trim().min(1),
});

export type LookupBody = z.infer<typeof lookupBodySchema>;

export const lookupResponseSchema = z.object({
  data: z.object({
    manageToken: z.string(),
    manageUrl: z.string(),
  }),
});
