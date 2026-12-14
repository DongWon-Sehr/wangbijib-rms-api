import type { Db } from '../../infra/db/client.js';
import { siteSettings } from '../../infra/db/schema/index.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';

/** Booking-site display switches; a missing row means off. */
export async function getSiteSettings(db: Pick<Db, 'select'>) {
  const rows = await db.select().from(siteSettings);
  return { allLocationsMap: rows.some((r) => r.key === 'all_locations_map' && r.enabled) };
}

export async function setAllLocationsMap(db: Db, principal: AdminPrincipal, enabled: boolean, clock: ClockPort) {
  const before = (await getSiteSettings(db)).allLocationsMap;
  const now = clock.now();
  await db
    .insert(siteSettings)
    .values({ key: 'all_locations_map', enabled, updatedAt: now })
    .onConflictDoUpdate({ target: siteSettings.key, set: { enabled, updatedAt: now } });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'SITE_SETTING_UPDATE',
    targetType: 'SITE_SETTING',
    targetId: 'all_locations_map',
    changes: { enabled: { before, after: enabled } },
  });
  return getSiteSettings(db);
}
