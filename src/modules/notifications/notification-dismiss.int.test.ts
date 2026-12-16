// Per-admin dismiss / clear-all of the header popovers (reservation-api.md 6.2): the data stays, other admins unaffected.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activityLogs, adminUsers, emailLogs, notificationDismissals, reservations } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
let h: Harness;
let me: string;
let other: string;

beforeAll(async () => {
  h = await startHarness();
  me = await sessionCookie(h, await createAdmin(h, 'ADMIN', [BRANCH]));
  other = await sessionCookie(h, await createAdmin(h, 'ADMIN', [BRANCH]));
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const call = (cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string) =>
  h.app.inject({ method, url: `/api/v1/admin/notifications${url}`, headers: { cookie, origin: CONSOLE_ORIGIN } });
const itemIds = async (cookie: string) => ((await call(cookie, 'GET', '/items')).json().data.items as { id: string }[]).map((i) => i.id).sort();
const counts = async (cookie: string) => (await call(cookie, 'GET', '/counts')).json().data;
const feedIds = async (cookie: string) => ((await call(cookie, 'GET', '/activity')).json().data.items as { id: string }[]).map((i) => i.id).sort();
const pendingUser = async (name: string) =>
  (await h.db.insert(adminUsers).values({ email: `${name}@wangbijib.test`, name, approvalStatus: 'PENDING' }).returning())[0]!.id;
// A guest booking in BRANCH (feed items need a reservation in the admin's branches to show and count as unread).
const feedLog = async () => {
  const [r] = await h.db
    .insert(reservations)
    .values({
      reservationCode: `WBJ-F${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      branchId: BRANCH,
      reservedDate: '2099-01-11',
      slotTime: '18:00:00',
      reservedAt: new Date('2099-01-11T09:00:00Z'),
      pax: 2,
      guestName: 'Guest',
      guestEmail: 'feed@example.com',
      guestPhone: '+14155550112',
      guestCountryCode: 'US',
      status: 'CONFIRMED',
      depositStatus: 'NA',
      depositAmount: '0',
    })
    .returning();
  return (
    await h.db
      .insert(activityLogs)
      .values({ actorType: 'GUEST', action: 'RESERVATION_CREATE', targetType: 'RESERVATION', targetId: r!.id })
      .returning()
  )[0]!.id;
};

describe('notification dismiss / clear all', () => {
  it('bell: dismiss one, clear all, counts follow, other admin unaffected, a new item after clear shows', async () => {
    const [res] = await h.db
      .insert(reservations)
      .values({
        reservationCode: 'WBJ-DSM001',
        branchId: BRANCH,
        reservedDate: '2099-01-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2099-01-10T09:00:00Z'),
        pax: 2,
        guestName: 'Guest',
        guestEmail: 'bounce@example.com',
        guestPhone: '+14155550111',
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus: 'NA',
        depositAmount: '0',
      })
      .returning();
    await h.db.insert(emailLogs).values({ reservationId: res!.id, recipientEmail: 'bounce@example.com', subject: 's', status: 'BOUNCED' });
    const u1 = await pendingUser('pending-one');
    const u2 = await pendingUser('pending-two');
    const all = [`bounce:${res!.id}`, `user:${u1}`, `user:${u2}`].sort();
    expect(await itemIds(me)).toEqual(all);
    expect((await counts(me)).totalBadgeCount).toBe(3);

    expect((await call(me, 'DELETE', `/items/user:${u1}`)).statusCode).toBe(204);
    expect((await call(me, 'DELETE', `/items/user:${u1}`)).statusCode).toBe(204); // repeatable
    expect(await itemIds(me)).toEqual(all.filter((i) => i !== `user:${u1}`));
    expect(await counts(me)).toMatchObject({ totalBadgeCount: 2, counts: { bouncedEmails: 1, pendingApprovalUsers: 1 } });
    expect(await itemIds(other)).toEqual(all);
    expect((await call(me, 'DELETE', '/items/not-an-item')).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'DELETE', url: `/api/v1/admin/notifications/items/user:${u2}`, headers: { cookie: me } })).statusCode).toBe(403); // CSRF origin

    expect((await call(me, 'POST', '/items/clear')).statusCode).toBe(204);
    expect(await itemIds(me)).toEqual([]);
    expect((await counts(me)).totalBadgeCount).toBe(0);
    expect(await h.db.select().from(notificationDismissals)).toHaveLength(0); // superseded by the clear
    // Data stays: the pending user and the bounce are still there for the other admin.
    expect(await itemIds(other)).toEqual(all);
    expect((await counts(other)).totalBadgeCount).toBe(3);

    const u3 = await pendingUser('pending-three');
    expect(await itemIds(me)).toEqual([`user:${u3}`]);
    expect((await counts(me)).counts.pendingApprovalUsers).toBe(1);
  });

  it('activity feed: dismiss one, clear all, unread follows, other admin unaffected, a new item after clear shows', async () => {
    const a = await feedLog();
    const b = await feedLog();
    expect(await feedIds(me)).toEqual([a, b].sort());

    expect((await call(me, 'DELETE', `/activity/${a}`)).statusCode).toBe(204);
    const feed = (await call(me, 'GET', '/activity')).json().data;
    expect(feed.items.map((i: { id: string }) => i.id)).toEqual([b]);
    expect(feed.unreadCount).toBe(1);
    expect(await feedIds(other)).toEqual([a, b].sort());

    expect((await call(me, 'POST', '/activity/clear')).statusCode).toBe(204);
    expect((await call(me, 'GET', '/activity')).json().data).toEqual({ unreadCount: 0, items: [] });
    expect(await feedIds(other)).toEqual([a, b].sort());
    expect(await h.db.select().from(activityLogs).where(eq(activityLogs.id, a))).toHaveLength(1);

    const c = await feedLog();
    expect(await feedIds(me)).toEqual([c]);
  });
});
