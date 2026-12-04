import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { branches, branchOperatingHours } from '../../infra/db/schema/index.js';

export async function listPublicBranches(db: Db) {
  const branchRows = await db
    .select()
    .from(branches)
    .where(inArray(branches.bookingMode, ['ONLINE', 'WALK_IN_ONLY']))
    .orderBy(asc(branches.displayOrder), asc(branches.slug));

  if (!branchRows.length) return [];

  const hoursRows = await db
    .select()
    .from(branchOperatingHours)
    .where(
      inArray(
        branchOperatingHours.branchId,
        branchRows.map((b) => b.id),
      ),
    )
    .orderBy(asc(branchOperatingHours.dayOfWeek));

  const hoursByBranch = new Map<string, typeof hoursRows>();
  for (const h of hoursRows) {
    const list = hoursByBranch.get(h.branchId) ?? [];
    list.push(h);
    hoursByBranch.set(h.branchId, list);
  }

  return branchRows.map((branch) => ({
    ...branch,
    operatingHours: hoursByBranch.get(branch.id) ?? [],
  }));
}

export async function findVisibleBranchBySlug(db: Db, slug: string) {
  const [branch] = await db
    .select()
    .from(branches)
    .where(and(eq(branches.slug, slug), ne(branches.bookingMode, 'HIDDEN')))
    .limit(1);
  return branch ?? null;
}
