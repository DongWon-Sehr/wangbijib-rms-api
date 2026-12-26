import { z } from 'zod';

export const createPublicReservationHeadersSchema = z.object({
  'x-booking-session': z.string().optional(),
  'idempotency-key': z.string().optional(),
});

export const createPublicReservationBodySchema = z.object({
  branchSlug: z.string().min(1),
  reservedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slotTime: z.string().regex(/^\d{2}:\d{2}$/),
  pax: z.number().int().min(1),
  guestName: z.string().min(1),
  guestEmail: z.email(),
  guestPhone: z.string().min(1),
  notes: z.string().max(1000).nullable().optional(),
  policyAgreed: z.boolean(),
  policyVersion: z.string().trim().min(1).max(32),
  turnstileToken: z.string().trim().min(1),
  // Deposit-sized party: which enabled provider takes the deposit (GET /public/payment-providers). Default: the first enabled one.
  paymentProvider: z.enum(['paypal', 'stripe']).optional(),
  // pendingToken from an earlier PENDING_PAYMENT response: resubmitting Step 3 reuses that hold (reservation-api.md 4.3.1).
  resumePendingToken: z.string().trim().min(1).max(200).nullable().optional(),
});

export type CreatePublicReservationBody = z.infer<typeof createPublicReservationBodySchema>;

export const createPublicReservationResponseSchema = z.object({
  data: z.object({
    reservationCode: z.string(),
    status: z.enum(['CONFIRMED', 'PENDING_PAYMENT']),
    depositStatus: z.enum(['NA', 'PENDING']),
    depositAmountUsd: z.number().int().min(0),
    paymentExpiresAt: z.iso.datetime().nullable(),
    paypal: z
      .object({
        orderId: z.string(),
        currency: z.literal('USD'),
        amount: z.string(),
      })
      .nullable(),
    // Set instead of `paypal` when the deposit goes through Stripe.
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
    // Secret for resume/release of this PENDING_PAYMENT hold; null for CONFIRMED (1-8 pax).
    pendingToken: z.string().nullable(),
    // Guest manage token (same as the confirmation mail's /r/:token link) when CONFIRMED; null while payment is pending.
    manageToken: z.string().nullable(),
  }),
});

export type CreatePublicReservationResponse = z.infer<typeof createPublicReservationResponseSchema>;

export const releasePendingParamsSchema = z.object({ code: z.string().min(1).max(32) });
export const releasePendingBodySchema = z.object({ pendingToken: z.string().trim().min(1).max(200) });
