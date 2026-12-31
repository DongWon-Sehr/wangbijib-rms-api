import { sql } from 'drizzle-orm';
import { bigint, boolean, char, check, date, index, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { adminUsers } from './admin.js';
import { branches } from './branches.js';
import { inList } from './columns.js';
import { FEE_BEARERS, legacyReservationPayments, reservationPayments, type FeeBearer } from './payments.js';

export const SETTLEMENT_STATUSES = ['CONFIRMED', 'PAID', 'CANCELLED'] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

export const SETTLEMENT_ITEM_KINDS = ['CHARGE', 'ADJUSTMENT'] as const;
export type SettlementItemKind = (typeof SETTLEMENT_ITEM_KINDS)[number];

// One branch, one visit month, amounts frozen at confirmation (payment-and-deposit-policy.md 7.2).
export const settlementStatements = pgTable(
  'settlement_statements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'restrict' }),
    month: char('month', { length: 7 }).notNull(),
    status: text('status').$type<SettlementStatus>().notNull().default('CONFIRMED'),
    // KRW for one unit of the currency, as typed in; also covers currencies this branch had no charge in.
    rates: jsonb('rates').$type<Record<string, number>>().notNull(),
    rateDate: date('rate_date').notNull(),
    payToBranchKrw: bigint('pay_to_branch_krw', { mode: 'number' }).notNull(),
    dueFromBranchKrw: bigint('due_from_branch_krw', { mode: 'number' }).notNull(),
    confirmedBy: uuid('confirmed_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull(),
    paidOn: date('paid_on'),
    paidNote: text('paid_note'),
    paidBy: uuid('paid_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    cancelReason: text('cancel_reason'),
    cancelledBy: uuid('cancelled_by').references(() => adminUsers.id, { onDelete: 'set null' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('uq_settlement_statements_live').on(t.branchId, t.month).where(sql`status <> 'CANCELLED'`),
    check('chk_settlement_statements_status', inList(t.status, SETTLEMENT_STATUSES)),
    check('chk_settlement_statements_month', sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);

// Frozen copy of each charge. The references only find the charge again for later adjustments; without them the numbers stay.
export const settlementStatementItems = pgTable(
  'settlement_statement_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    statementId: uuid('statement_id').notNull().references(() => settlementStatements.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<SettlementItemKind>().notNull(),
    legacyPaymentId: uuid('legacy_payment_id').references(() => legacyReservationPayments.id, { onDelete: 'set null' }),
    paymentId: uuid('payment_id').references(() => reservationPayments.id, { onDelete: 'set null' }),
    originMonth: char('origin_month', { length: 7 }).notNull(),
    reservationCode: text('reservation_code'),
    visitDate: date('visit_date'),
    chargedAt: timestamp('charged_at', { withTimezone: true }).notNull(),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    currency: char('currency', { length: 3 }).notNull(),
    captured: numeric('captured', { precision: 12, scale: 2 }).notNull(),
    refunded: numeric('refunded', { precision: 12, scale: 2 }).notNull(),
    fee: numeric('fee', { precision: 12, scale: 2 }),
    feeBearer: text('fee_bearer').$type<FeeBearer>().notNull(),
    branchPaid: boolean('branch_paid').notNull(),
    payToBranch: numeric('pay_to_branch', { precision: 12, scale: 2 }).notNull(),
    dueFromBranch: numeric('due_from_branch', { precision: 12, scale: 2 }).notNull(),
    rate: numeric('rate', { precision: 12, scale: 4 }).notNull(),
    payToBranchKrw: bigint('pay_to_branch_krw', { mode: 'number' }).notNull(),
    dueFromBranchKrw: bigint('due_from_branch_krw', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('idx_settlement_statement_items_statement').on(t.statementId),
    check('chk_settlement_statement_items_kind', inList(t.kind, SETTLEMENT_ITEM_KINDS)),
    check('chk_settlement_statement_items_fee_bearer', inList(t.feeBearer, FEE_BEARERS)),
  ],
);
