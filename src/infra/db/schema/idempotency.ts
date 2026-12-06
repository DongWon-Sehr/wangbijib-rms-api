import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, primaryKey, smallint, text, timestamp } from 'drizzle-orm/pg-core';
import { createdAt } from './columns.js';

export const IDEMPOTENCY_STATUSES = ['IN_PROGRESS', 'COMPLETED', 'FAILED'] as const;
export type IdempotencyStatus = (typeof IDEMPOTENCY_STATUSES)[number];

// data-model.md 3.5
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    key: text().notNull(),
    scope: text().notNull(),
    requestHash: text().notNull(),
    status: text({ enum: IDEMPOTENCY_STATUSES }).notNull(),
    responseStatus: smallint(),
    responseBody: jsonb(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.key, t.scope] }),
    check('chk_idempotency_keys_status', sql`${t.status} IN ('IN_PROGRESS','COMPLETED','FAILED')`),
    index('idx_idempotency_keys_expires').on(t.expiresAt),
  ],
);
