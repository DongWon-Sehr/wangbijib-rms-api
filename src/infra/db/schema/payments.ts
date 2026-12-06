import { sql } from 'drizzle-orm';
import {
  char,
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
import { reservations } from './reservations.js';

export const PAYMENT_PROVIDERS = ['paypal', 'legacy_squarespace'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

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
    captureId: text('capture_id').unique(),
    refundId: text('refund_id').unique(),
    authorizedAmount: numeric('authorized_amount', { precision: 10, scale: 2 }).notNull(),
    capturedAmount: numeric('captured_amount', { precision: 10, scale: 2 }),
    refundedAmount: numeric('refunded_amount', { precision: 10, scale: 2 }),
    paypalFee: numeric('paypal_fee', { precision: 10, scale: 2 }),
    netAmount: numeric('net_amount', { precision: 10, scale: 2 }),
    // Cumulative PayPal fee returned on refunds (refund seller_payable_breakdown.paypal_fee); fee borne = paypalFee - refundedFee.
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
  ],
);
