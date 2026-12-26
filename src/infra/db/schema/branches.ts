import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './columns.js';

export type I18nText = { en: string; ko: string; ja?: string; zh?: string };

// data-model.md 3.1
export const branches = pgTable(
  'branches',
  {
    id: uuid().primaryKey().defaultRandom(),
    slug: text().notNull().unique(),
    nameI18n: jsonb('name_i18n').$type<I18nText>().notNull(),
    address: text().notNull().default(''),
    googleMapLink: text(),
    googleMapEmbedUrl: text(),
    descriptionI18n: jsonb('description_i18n').$type<Partial<I18nText>>().notNull().default({}),
    promoTextI18n: jsonb('promo_text_i18n').$type<Partial<I18nText>>(),
    isNew: boolean().notNull().default(false),
    displayOrder: smallint().notNull().default(0),
    maxPax: smallint().notNull().default(20),
    telegramChatId: text(),
    bookingMode: text({ enum: ['ONLINE', 'WALK_IN_ONLY', 'HIDDEN'] }).notNull().default('ONLINE'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('chk_branches_name_i18n', sql`${t.nameI18n} ? 'en' AND ${t.nameI18n} ? 'ko'`),
    check('chk_branches_max_pax', sql`${t.maxPax} >= 0 AND ${t.maxPax} <= 79`),
    check('chk_branches_booking_mode', sql`${t.bookingMode} IN ('ONLINE', 'WALK_IN_ONLY', 'HIDDEN')`),
  ],
);

export const branchOperatingHours = pgTable(
  'branch_operating_hours',
  {
    id: uuid().primaryKey().defaultRandom(),
    branchId: uuid().notNull().references(() => branches.id, { onDelete: 'cascade' }),
    dayOfWeek: smallint().notNull(),
    isClosed: boolean().notNull().default(false),
    openTime: time().notNull().default('11:30:00'),
    closeTime: time().notNull().default('21:00:00'),
    breakStartTime: time(),
    breakEndTime: time(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('uq_branch_operating_hours_branch_day').on(t.branchId, t.dayOfWeek),
    check('chk_branch_operating_hours_day', sql`${t.dayOfWeek} BETWEEN 0 AND 6`),
    check('chk_branch_operating_hours_open_close', sql`${t.openTime} < ${t.closeTime}`),
    check(
      'chk_branch_operating_hours_break_range',
      sql`(${t.breakStartTime} IS NULL AND ${t.breakEndTime} IS NULL) OR (${t.breakStartTime} IS NOT NULL AND ${t.breakEndTime} IS NOT NULL AND ${t.openTime} < ${t.breakStartTime} AND ${t.breakStartTime} < ${t.breakEndTime} AND ${t.breakEndTime} <= ${t.closeTime})`,
    ),
  ],
);

export const publicHolidays = pgTable(
  'public_holidays',
  {
    holidayDate: date().primaryKey(),
    name: text().notNull(),
    source: text({ enum: ['API', 'MANUAL'] }).notNull(),
    isActive: boolean().notNull().default(true),
    // An admin toggled is_active on an API row: sync keeps that choice (reservation-and-slot-policy 4.1).
    adminOverride: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('chk_public_holidays_source', sql`${t.source} IN ('API', 'MANUAL')`)],
);

const tenMinuteSlot = (col: unknown) =>
  sql`EXTRACT(MINUTE FROM ${col})::int % 10 = 0 AND EXTRACT(SECOND FROM ${col}) = 0`;

export const slotDefaults = pgTable(
  'slot_defaults',
  {
    branchId: uuid().notNull().references(() => branches.id, { onDelete: 'cascade' }),
    slotTime: time().notNull(),
    capacity: smallint().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.branchId, t.slotTime] }),
    check('chk_slot_defaults_slot_time', tenMinuteSlot(t.slotTime)),
    check('chk_slot_defaults_capacity', sql`${t.capacity} >= 0`),
  ],
);

export const slotOverrides = pgTable(
  'slot_overrides',
  {
    branchId: uuid().notNull().references(() => branches.id, { onDelete: 'cascade' }),
    overrideDate: date().notNull(),
    slotTime: time().notNull(),
    capacity: smallint().notNull(),
    reason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.branchId, t.overrideDate, t.slotTime] }),
    foreignKey({ columns: [t.branchId, t.slotTime], foreignColumns: [slotDefaults.branchId, slotDefaults.slotTime] }).onDelete('cascade'),
    check('chk_slot_overrides_slot_time', tenMinuteSlot(t.slotTime)),
    check('chk_slot_overrides_capacity', sql`${t.capacity} >= 0`),
  ],
);

// Booking-site display switches set in the console; a missing row means off.
export const SITE_SETTING_KEYS = ['all_locations_map'] as const;
export const siteSettings = pgTable('site_settings', {
  key: text('key').$type<(typeof SITE_SETTING_KEYS)[number]>().primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  updatedAt: updatedAt(),
});

// Booking rules shared by every branch (data-model.md): one row, edited by ADMIN only.
export const bookingPolicy = pgTable(
  'booking_policy',
  {
    id: boolean().primaryKey().default(true),
    bookingCutoffHours: integer().notNull().default(6),
    modifyCutoffMinutes: integer().notNull().default(30),
    cancelCutoffMinutes: integer().notNull().default(1),
    maxAdvanceDays: integer().notNull().default(21),
    // Deposit tiers edited in the console, sorted by minPax without overlap; pax in no tier pays nothing
    // (payment-and-deposit-policy.md 2.1). The API validates the shape (admin-ops/booking-policy.ts).
    depositTiers: jsonb()
      .$type<Array<{ minPax: number; maxPax: number; amountUsd: number }>>()
      .notNull()
      .default([
        { minPax: 5, maxPax: 8, amountUsd: 50 },
        { minPax: 9, maxPax: 19, amountUsd: 100 },
        { minPax: 20, maxPax: 29, amountUsd: 200 },
        { minPax: 30, maxPax: 39, amountUsd: 300 },
        { minPax: 40, maxPax: 49, amountUsd: 400 },
        { minPax: 50, maxPax: 59, amountUsd: 500 },
        { minPax: 60, maxPax: 69, amountUsd: 600 },
        { minPax: 70, maxPax: 79, amountUsd: 700 },
      ]),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('chk_booking_policy_single_row', sql`${t.id}`),
    check('chk_booking_policy_booking_cutoff_hours', sql`${t.bookingCutoffHours} >= 0 AND ${t.bookingCutoffHours} <= 720`),
    check('chk_booking_policy_modify_cutoff_minutes', sql`${t.modifyCutoffMinutes} >= 0 AND ${t.modifyCutoffMinutes} <= 43200`),
    check('chk_booking_policy_cancel_cutoff_minutes', sql`${t.cancelCutoffMinutes} >= 0 AND ${t.cancelCutoffMinutes} <= 43200`),
    check('chk_booking_policy_max_advance_days', sql`${t.maxAdvanceDays} >= 1 AND ${t.maxAdvanceDays} <= 30`),
  ],
);
