import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { inList } from './columns.js';
import { reservations } from './reservations.js';


export const PAYMENT_PROVIDERS = ['paypal', 'stripe', 'legacy_squarespace'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

// Providers guests can pay a new deposit with; keys live in the server env, this only switches them on and off.
export const CHECKOUT_PROVIDERS = ['paypal', 'stripe'] as const;
export type CheckoutProvider = (typeof CHECKOUT_PROVIDERS)[number];

export const paymentProviderSettings = pgTable('payment_provider_settings', {
  code: text('code').$type<CheckoutProvider>().primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  // Last successful connection check (required to switch a provider on).
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const PAYMENT_KINDS = ['INITIAL', 'INCREMENTAL'] as const;
export type PaymentKind = (typeof PAYMENT_KINDS)[number];

export const PAYMENT_STATUSES = [
  'CREATED',
  'AUTHORIZED',
  'CAPTURED',
  'VOIDED',
  'EXPIRED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'FAILED',
  'CAPTURE_DECLINED',
  'VOID_PENDING',
  // Stripe: the card is saved at booking, nothing is held yet (payment-and-deposit-policy.md 3.6).
  'CARD_SAVED',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const CAPTURE_REASONS = [
  'NO_SHOW',
  'LATE_CANCEL_50',
  'LATE_CANCEL_100',
  'ADMIN_MANUAL',
] as const;
export type CaptureReason = (typeof CAPTURE_REASONS)[number];

export const reservationPayments = pgTable(
  'reservation_payments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationId: uuid('reservation_id')
      .notNull()
      .references(() => reservations.id, { onDelete: 'restrict' }),
    provider: text('provider').$type<PaymentProvider>().notNull().default('paypal'),
    paymentKind: text('payment_kind').$type<PaymentKind>().notNull().default('INITIAL'),
    orderId: text('order_id').unique(),
    authorizationId: text('authorization_id').unique(),
    // Stripe customer + card saved at booking; the hold is placed with them 3 days before the visit.
    savedCustomerId: text('saved_customer_id'),
    savedPaymentMethodId: text('saved_payment_method_id'),
    // Masked card for staff ("VISA •••• 4206"): brand and last digits only, never the number.
    cardBrand: text('card_brand'),
    cardLast4: text('card_last4'),
    captureId: text('capture_id').unique(),
    refundId: text('refund_id').unique(),
    authorizedAmount: numeric('authorized_amount', { precision: 10, scale: 2 }).notNull(),
    capturedAmount: numeric('captured_amount', { precision: 10, scale: 2 }),
    refundedAmount: numeric('refunded_amount', { precision: 10, scale: 2 }),
    // PG fee on the capture, any provider (PayPal seller_receivable_breakdown, Stripe balance transaction).
    providerFee: numeric('provider_fee', { precision: 10, scale: 2 }),
    // paypal_fee (pre-1.4.0 name) stays in the DB until release 2 and is left out here on purpose, so release 2 can drop
    // it while this image is still the rollback target (data-model.md 10).
    netAmount: numeric('net_amount', { precision: 10, scale: 2 }),
    // Cumulative PG fee returned on refunds (PayPal refund seller_payable_breakdown.paypal_fee); fee borne = providerFee - refundedFee.
    refundedFee: numeric('refunded_fee', { precision: 10, scale: 2 }),
    penaltyRate: smallint('penalty_rate'),
    captureReason: text('capture_reason').$type<CaptureReason>(),
    currency: char('currency', { length: 3 }).notNull().default('USD'),
    status: text('status').$type<PaymentStatus>().notNull().default('CREATED'),
    pendingChangesJson: jsonb('pending_changes_json').$type<Record<string, unknown> | null>(),
    baseVersion: integer('base_version'),
    pendingExpiresAt: timestamp('pending_expires_at', { withTimezone: true }),
    authorizedAt: timestamp('authorized_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    rawPayload: jsonb('raw_payload').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_reservation_payments_res_id').on(t.reservationId),
    uniqueIndex('uq_reservation_payments_one_authorized')
      .on(t.reservationId)
      .where(sql`${t.status} = 'AUTHORIZED'`),
    uniqueIndex('uq_reservation_payments_one_pending_incremental')
      .on(t.reservationId)
      .where(sql`${t.paymentKind} = 'INCREMENTAL' AND ${t.status} = 'CREATED'`),
    check('chk_reservation_payments_provider', inList(t.provider, PAYMENT_PROVIDERS)),
    check('chk_reservation_payments_payment_kind', inList(t.paymentKind, PAYMENT_KINDS)),
    check('chk_reservation_payments_status', inList(t.status, PAYMENT_STATUSES)),
    check('chk_reservation_payments_capture_reason', sql`${t.captureReason} IS NULL OR ${inList(t.captureReason, CAPTURE_REASONS)}`),
  ],
);
