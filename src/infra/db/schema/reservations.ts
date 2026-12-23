import { sql, type SQL } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { adminUsers } from './admin.js';
import { branches } from './branches.js';
import { createdAt, updatedAt } from './columns.js';

export const RESERVATION_STATUSES = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'NO_SHOW',
  'CANCELLED',
  'EXPIRED',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

// Staff screens show only reservations that were once CONFIRMED. Unpaid holds (PENDING_PAYMENT) and
// never-confirmed EXPIRED rows stay in DB/logs only (slot hold accounting, payment logs, webhooks).
export const STAFF_VISIBLE_STATUSES = ['CONFIRMED', 'NO_SHOW', 'CANCELLED'] as const;
export type StaffVisibleStatus = (typeof STAFF_VISIBLE_STATUSES)[number];
export const isStaffVisibleStatus = (s: string): s is StaffVisibleStatus =>
  (STAFF_VISIBLE_STATUSES as readonly string[]).includes(s);
// Console-only status: VISITED (방문완료) = CONFIRMED whose visit time + VISIT_DONE_AFTER_MS has passed. Never stored.
export const DISPLAY_STATUSES = ['CONFIRMED', 'VISITED', 'NO_SHOW', 'CANCELLED'] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

export const DEPOSIT_STATUSES = [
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
  // 9+ deposit owed and requested by mail (staff-made, or imported from the old site unpaid): paid on the manage page
  // like AUTH_FAILED (payment-and-deposit-policy.md 3.6, data-model.md 8.2).
  'DEPOSIT_PENDING',
] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

// data-model.md 3.2
export const reservations = pgTable(
  'reservations',
  {
    id: uuid().primaryKey().defaultRandom(),
    reservationCode: text().notNull().unique(),
    branchId: uuid().notNull().references(() => branches.id),
    reservedDate: date().notNull(),
    slotTime: time().notNull(),
    reservedAt: timestamp({ withTimezone: true }).notNull(),
    pax: smallint().notNull(),
    guestName: text().notNull(),
    guestEmail: text().notNull(),
    guestPhone: text().notNull(),
    guestCountryCode: varchar({ length: 7 }).notNull().default('UNKNOWN'),
    notes: text(),
    // Branch promotion (English) shown when the guest booked online, kept even if the branch changes it later.
    promoText: text(),
    internalNotes: text(),
    privateNotes: text(),
    searchText: text().generatedAlwaysAs(
      (): SQL =>
        sql`reservation_code || ' ' || guest_name || ' ' || guest_email || ' ' || guest_phone || ' ' || COALESCE(notes, '') || ' ' || COALESCE(internal_notes, '') || ' ' || COALESCE(private_notes, '')`,
    ),
    status: text({ enum: RESERVATION_STATUSES }).notNull(),
    depositStatus: text({ enum: DEPOSIT_STATUSES }).notNull().default('NA'),
    depositAmount: numeric({ precision: 10, scale: 2 }).notNull().default('0'),
    // DEPOSIT_PENDING only: pay by this time or the reservation is auto-cancelled (payment-and-deposit-policy.md 3.6).
    depositDueAt: timestamp({ withTimezone: true }),
    manageTokenVersion: integer().notNull().default(1),
    createdByAdminId: uuid().references((): AnyPgColumn => adminUsers.id, { onDelete: 'set null' }),
    pendingExpiresAt: timestamp({ withTimezone: true }),
    version: integer().notNull().default(1),
    policyVersion: varchar({ length: 32 }),
    policyAgreedAt: timestamp({ withTimezone: true }),
    cancelReason: text(),
    transferredFromReservationId: uuid().references((): AnyPgColumn => reservations.id),
    transferredToReservationId: uuid().references((): AnyPgColumn => reservations.id),
    cancelledAt: timestamp({ withTimezone: true }),
    noShowAt: timestamp({ withTimezone: true }),
    anonymizedAt: timestamp({ withTimezone: true }),
    // Visit date the day-before reminder was sent for; a date change makes the new date eligible again.
    reminderSentDate: date(),
    // Staff mailed a requiresAltBranch template and wait for the guest's answer; cleared on cancel/no-show/transfer or by staff.
    transferRequestedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('chk_reservations_pax', sql`${t.pax} >= 1 AND ${t.pax} <= 100`),
    check(
      'chk_reservations_status',
      sql`${t.status} IN ('PENDING_PAYMENT','CONFIRMED','NO_SHOW','CANCELLED','EXPIRED')`,
    ),
    check(
      'chk_reservations_deposit_status',
      sql`${t.depositStatus} IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','CAPTURE_DECLINED','TRANSFERRED','CARD_SAVED','AUTH_FAILED','DEPOSIT_PENDING')`,
    ),
    check('chk_reservations_deposit_amount', sql`${t.depositAmount} >= 0`),
    check(
      'chk_reservations_pending_expires',
      sql`(${t.status} = 'PENDING_PAYMENT') = (${t.pendingExpiresAt} IS NOT NULL)`,
    ),
    check(
      'chk_reservations_transfer_to',
      sql`${t.transferredToReservationId} IS NULL OR (${t.status} = 'CANCELLED' AND ${t.cancelReason} = 'BRANCH_TRANSFER')`,
    ),
    uniqueIndex('uq_reservations_transferred_from')
      .on(t.transferredFromReservationId)
      .where(sql`${t.transferredFromReservationId} IS NOT NULL`),
    index('idx_reservations_slot_active')
      .on(t.branchId, t.reservedDate, t.slotTime)
      .where(sql`${t.status} IN ('PENDING_PAYMENT', 'CONFIRMED')`),
    index('idx_reservations_pending_expires')
      .on(t.pendingExpiresAt)
      .where(sql`${t.status} = 'PENDING_PAYMENT'`),
    index('idx_reservations_auto_void_due')
      .on(t.reservedDate)
      .where(sql`${t.status} = 'CONFIRMED' AND ${t.depositStatus} = 'AUTHORIZED'`),
    index('idx_reservations_branch_date').on(t.branchId, sql`${t.reservedDate} DESC`, t.slotTime),
    index('idx_reservations_created_at').on(sql`${t.createdAt} DESC`),
    index('idx_reservations_guest_phone_active')
      .on(t.guestPhone)
      .where(sql`${t.status} IN ('PENDING_PAYMENT', 'CONFIRMED')`),
    index('idx_reservations_guest_email').on(sql`LOWER(${t.guestEmail})`, sql`${t.reservedDate} DESC`),
    index('idx_reservations_stats').on(t.reservedDate, t.branchId, t.status, t.guestCountryCode),
    index('idx_reservations_unmasked')
      .on(t.reservedDate)
      .where(sql`${t.anonymizedAt} IS NULL`),
    index('idx_reservations_search_text_trgm').using('gin', sql`${t.searchText} gin_trgm_ops`),
  ],
);
