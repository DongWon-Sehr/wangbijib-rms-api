import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { branchOperatingHours, branches, slotDefaults, slotOverrides, telegramChannels } from '../../infra/db/schema/index.js';
import { seedDatabase } from './seed.js';

let container: StartedPostgreSqlContainer;
let database: ReturnType<typeof createDb>;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  database = createDb(container.getConnectionUri());
  await runMigrations(database.db);
}, 120_000);

afterAll(async () => {
  await database?.close();
  await container?.stop();
});

const count = async (table: typeof branches | typeof branchOperatingHours | typeof slotDefaults) =>
  (await database.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]!.n;

describe('seed (PostgreSQL 16)', () => {
  it('loads 9 branches, 63 operating-hour rows and 10-minute slot lists', async () => {
    await seedDatabase(database.db, { HQ: '-100hq', ALERT: '', branches: { jongno: '-100jongno' } });
    expect(await count(branches)).toBe(9);
    expect(await count(branchOperatingHours)).toBe(63);
    expect(await count(slotDefaults)).toBe(9 * 58);

    const [jongno] = await database.db.select().from(branches).where(eq(branches.slug, 'jongno'));
    expect(jongno).toMatchObject({
      id: 'f6a0f993-6641-4753-b5f9-25af364ce1ed',
      nameI18n: { en: 'Wangbijib Jongno Branch', ko: '왕비집 종로점' },
      holidayUsesSundayHours: true,
      telegramChatId: '-100jongno',
      maxPax: 64,
    });
    const channels = await database.db.select().from(telegramChannels).orderBy(telegramChannels.code);
    expect(channels.map((c) => [c.code, c.chatId])).toEqual([['ALERT', null], ['HQ', '-100hq']]);
  });

  it('is idempotent and never overwrites console edits or removed slots', async () => {
    const [jongno] = await database.db.select().from(branches).where(eq(branches.slug, 'jongno'));
    await database.db.update(branches).set({ maxPax: 30, telegramChatId: '-100edited' }).where(eq(branches.id, jongno!.id));
    await database.db.update(telegramChannels).set({ chatId: '-100console' }).where(eq(telegramChannels.code, 'HQ'));
    await database.db.delete(slotDefaults).where(sql`${slotDefaults.branchId} = ${jongno!.id} AND ${slotDefaults.slotTime} = '11:30:00'`);

    await seedDatabase(database.db, { HQ: '-100hq', ALERT: '-100alert', branches: { jongno: '-100jongno' } });

    const [after] = await database.db.select().from(branches).where(eq(branches.slug, 'jongno'));
    expect(after).toMatchObject({ maxPax: 30, telegramChatId: '-100edited' });
    expect(await count(slotDefaults)).toBe(9 * 58 - 1);
    const channels = await database.db.select().from(telegramChannels).orderBy(telegramChannels.code);
    expect(channels.map((c) => [c.code, c.chatId])).toEqual([['ALERT', '-100alert'], ['HQ', '-100console']]);
  });

  it('enforces schema constraints', async () => {
    const [b] = await database.db.select().from(branches).limit(1);
    await expect(database.db.insert(slotDefaults).values({ branchId: b!.id, slotTime: '11:35:00' })).rejects.toThrow();
    await expect(
      database.db.insert(slotOverrides).values({ branchId: b!.id, overrideDate: '2026-12-25', slotTime: '08:00:00', capacity: 0 }),
    ).rejects.toThrow();
    await expect(database.db.update(branches).set({ maxPax: 80 }).where(eq(branches.id, b!.id))).rejects.toThrow();
  });
});
