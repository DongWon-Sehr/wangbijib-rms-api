import { createDb } from '../infra/db/client.js';
import { seedMailTemplates } from '../infra/db/seed-mail-templates.js';
import { readTelegramSeed, seedDatabase } from '../modules/branches/seed.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const file = process.env.TELEGRAM_SEED_FILE ?? 'seed/telegram-channels.local.json';

const { db, close } = createDb(url);
try {
  const telegram = await readTelegramSeed(file);
  if (!telegram) console.warn(`${file} not found: telegram chat IDs stay NULL`);
  await seedDatabase(db, telegram);
  // Staff templates too (e.g. 지점 변경 문의); existing rows, edited or not, are left as is.
  console.log(`mail templates inserted: ${await seedMailTemplates(db, { includeStaff: true })}`);
  console.log('seed applied');
} finally {
  await close();
}
