import { readFile } from 'node:fs/promises';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import { branchOperatingHours, branches, slotDefaults, telegramChannels } from '../../infra/db/schema/index.js';
import { generateSlotTimes } from './policy.js';
import { seedBranches, type SeedBranch } from './seed-data.js';

const telegramFileSchema = z.object({
  HQ: z.string().default(''),
  ALERT: z.string().default(''),
  branches: z.record(z.string(), z.string()).default({}),
});
export type TelegramSeed = z.infer<typeof telegramFileSchema>;

export async function readTelegramSeed(path: string): Promise<TelegramSeed | null> {
  const raw = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  return raw === null ? null : telegramFileSchema.parse(JSON.parse(raw));
}

// Idempotent: inserts missing rows only and never overwrites values edited in the console (data-model.md 6).
export async function seedDatabase(db: Db, telegram: TelegramSeed | null, data: SeedBranch[] = seedBranches) {
  await db.transaction(async (tx) => {
    for (const b of data) {
      await tx
        .insert(branches)
        .values({
          id: b.id,
          slug: b.slug,
          displayOrder: b.displayOrder,
          nameI18n: b.nameI18n,
          address: b.address,
          googleMapLink: b.googleMapLink,
          maxPax: b.maxPax,
          bookingMode: b.bookingMode,
          isNew: b.isNew,
          promoTextI18n: b.promoTextI18n,
          holidayUsesSundayHours: b.holidayUsesSundayHours,
        })
        .onConflictDoNothing({ target: branches.slug });
      const [row] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.slug, b.slug));
      const branchId = row!.id;

      await tx
        .insert(branchOperatingHours)
        .values(b.hours.map((h) => ({ branchId, ...h, isClosed: false })))
        .onConflictDoNothing();

      // Generate the slot list only for a branch that has none, so slots removed in the console stay removed.
      const [{ count }] = (await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(slotDefaults)
        .where(eq(slotDefaults.branchId, branchId))) as [{ count: number }];
      if (count === 0) {
        const times = generateSlotTimes(b.hours.map((h) => ({ ...h, isClosed: false })));
        if (times.length) await tx.insert(slotDefaults).values(times.map((slotTime) => ({ branchId, slotTime })));
      }

      const chatId = telegram?.branches[b.slug];
      if (chatId) {
        await tx
          .update(branches)
          .set({ telegramChatId: chatId, updatedAt: sql`now()` })
          .where(and(eq(branches.id, branchId), isNull(branches.telegramChatId)));
      }
    }

    for (const code of ['HQ', 'ALERT'] as const) {
      await tx.insert(telegramChannels).values({ code }).onConflictDoNothing();
      const chatId = telegram?.[code];
      if (chatId) {
        await tx
          .update(telegramChannels)
          .set({ chatId, updatedAt: sql`now()` })
          .where(and(eq(telegramChannels.code, code), isNull(telegramChannels.chatId)));
      }
    }
  });
}
