// Header 예약 알림 read state follows reservation_reads (reservation-api.md 6.2): an event after this admin's read_at is unread.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activityLogs, reservations } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const OTHER_BRANCH = '72ea69fb-bacd-4c02-ac99-38ca087cdad1';
let h: Harness;
let me: string;
let meId: string;
let other: string;
let manager: string;
let seq = 0;

beforeAll(async () => {
  h = await startHarness();
  meId = await createAdmin(h, 'ADMIN', [BRANCH, OTHER_BRANCH]);
  me = await sessionCookie(h, meId);
  other = await sessionCookie(h, await createAdmin(h, 'ADMIN', [BRANCH, OTHER_BRANCH]));
  manager = await sessionCookie(h, await createAdmin(h, 'MANAGER', [BRANCH]));
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const req = (cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string) =>
  h.app.inject({ method, url: `/api/v1/admin${url}`, headers: { cookie, origin: CONSOLE_ORIGIN } });
type Feed = { unreadCount: number; items: { id: string; reservationId: string; isRead: boolean }[] };
const feed = async (cookie: string): Promise<Feed> => (await req(cookie, 'GET', '/notifications/activity')).json().data;
const isRead = async (cookie: string, logId: string) => (await feed(cookie)).items.find((i) => i.id === logId)?.isRead;

const booking = async (branchId = BRANCH) =>
  (
    await h.db
      .insert(reservations)
      .values({
        reservationCode: `WBJ-RS${String(++seq).padStart(4, '0')}`,
        branchId,
        reservedDate: '2099-02-10',
        slotTime: '18:00:00',
        reservedAt: new Date('2099-02-10T09:00:00Z'),
        pax: 2,
        guestName: 'Guest',
        guestEmail: 'read-sync@example.com',
        guestPhone: '+14155550113',
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus: 'NA',
        depositAmount: '0',
      })
      .returning()
  )[0]!.id;
const event = async (reservationId: string, actorId: string | null = null) =>
  (
    await h.db
      .insert(activityLogs)
      .values({
        actorType: actorId ? 'ADMIN' : 'GUEST',
        actorId,
        action: 'RESERVATION_UPDATE',
        targetType: 'RESERVATION',
        targetId: reservationId,
      })
      .returning()
  )[0]!.id;
const clearAll = async () => {
  await req(me, 'POST', '/notifications/activity/clear');
  await req(other, 'POST', '/notifications/activity/clear');
  await req(manager, 'POST', '/notifications/activity/clear');
};

describe('예약 알림 read state follows reservation reads', () => {
  it('event before read_at is read, a later event is unread again, re-opening clears it; per admin; own actions read', async () => {
    await clearAll();
    const r = await booking();
    const e1 = await event(r);
    expect(await isRead(me, e1)).toBe(false);
    expect((await feed(me)).unreadCount).toBe(1);

    expect((await req(me, 'POST', `/reservations/${r}/read`)).statusCode).toBe(200);
    expect(await isRead(me, e1)).toBe(true);
    expect((await feed(me)).unreadCount).toBe(0);
    // Per admin: the other admin has not opened it.
    expect(await isRead(other, e1)).toBe(false);
    expect((await feed(other)).unreadCount).toBe(1);

    const e2 = await event(r);
    expect(await isRead(me, e1)).toBe(true);
    expect(await isRead(me, e2)).toBe(false);
    expect((await feed(me)).unreadCount).toBe(1);
    // A repeat read moves read_at forward (it used to keep the first one).
    expect((await req(me, 'POST', `/reservations/${r}/read`)).statusCode).toBe(200);
    expect(await isRead(me, e2)).toBe(true);
    expect((await feed(me)).unreadCount).toBe(0);

    // My own change is not news to me, but is to the other admin.
    const e3 = await event(r, meId);
    expect(await isRead(me, e3)).toBe(true);
    expect(await isRead(other, e3)).toBe(false);
  });

  it('read-all clears every unread item, including already-read reservations with newer events', async () => {
    await clearAll();
    const r1 = await booking();
    const r2 = await booking(OTHER_BRANCH);
    await req(me, 'POST', `/reservations/${r1}/read`);
    await event(r1);
    await event(r2);
    expect((await feed(me)).unreadCount).toBe(2);

    const res = await req(me, 'POST', '/reservations/read-all');
    expect(res.statusCode).toBe(200);
    const f = await feed(me);
    expect(f.unreadCount).toBe(0);
    expect(f.items.every((i) => i.isRead)).toBe(true);
    expect((await feed(other)).unreadCount).toBe(2);
  });

  it('dismiss still removes an unread item and its count', async () => {
    await clearAll();
    const a = await event(await booking());
    const b = await event(await booking());
    expect((await feed(me)).unreadCount).toBe(2);
    expect((await req(me, 'DELETE', `/notifications/activity/${a}`)).statusCode).toBe(204);
    const f = await feed(me);
    expect(f.items.map((i) => i.id)).toEqual([b]);
    expect(f.unreadCount).toBe(1);
  });

  it('unread count goes past the 20 listed items (capped at 21 = "20+"); branch scope applies before the limit', async () => {
    await clearAll();
    for (let i = 0; i < 25; i++) await event(await booking());
    // Newer events in a branch the manager cannot see must not push the manager's items out of the 20.
    for (let i = 0; i < 25; i++) await event(await booking(OTHER_BRANCH));

    const mine = await feed(me);
    expect(mine.items).toHaveLength(20);
    expect(mine.unreadCount).toBe(21);

    const mgr = await feed(manager);
    expect(mgr.items).toHaveLength(20);
    expect(mgr.unreadCount).toBe(21);

    await req(manager, 'POST', '/reservations/read-all');
    expect((await feed(manager)).unreadCount).toBe(0);
    expect((await feed(me)).unreadCount).toBe(21);
  });
});
