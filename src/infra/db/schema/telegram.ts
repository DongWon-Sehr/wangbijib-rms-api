import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// data-model.md 3.4. shortcut: FK updated_by -> admin_users is added with the admin_users table (stage 2).
export const telegramChannels = pgTable(
  'telegram_channels',
  {
    code: text({ enum: ['HQ', 'ALERT'] }).primaryKey(),
    chatId: text(),
    updatedBy: uuid(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('chk_telegram_channels_code', sql`${t.code} IN ('HQ', 'ALERT')`)],
);
