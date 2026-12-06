import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { adminUsers } from './admin.js';

// data-model.md 3.4
export const telegramChannels = pgTable(
  'telegram_channels',
  {
    code: text({ enum: ['HQ', 'ALERT'] }).primaryKey(),
    chatId: text(),
    updatedBy: uuid().references(() => adminUsers.id, { onDelete: 'set null' }),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('chk_telegram_channels_code', sql`${t.code} IN ('HQ', 'ALERT')`)],
);
