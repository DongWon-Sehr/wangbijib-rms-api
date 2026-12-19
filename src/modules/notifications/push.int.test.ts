// Web Push to the console home-screen app (reservation-api.md 6.12): subscriptions, the send pass, cleanup, off without keys.
import { createECDH } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { activityLogs, adminSessions, pushSubscriptions, reservations } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';
import { runPushCycle, PUSH_DEBOUNCE_MS } from './push.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const send = vi.mocked(webpush.sendNotification);

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
const VAPID = {
  VAPID_PUBLIC_KEY: ecdh.getPublicKey('base64url'),
  VAPID_PRIVATE_KEY: ecdh.getPrivateKey('base64url'),
  VAPID_SUBJECT: 'mailto:ops@wangbijib.test',
};
const PUSH = { publicKey: VAPID.VAPID_PUBLIC_KEY, privateKey: VAPID.VAPID_PRIVATE_KEY, subject: VAPID.VAPID_SUBJECT };
const logger = { warn: vi.fn() } as never;
const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
const keys = { p256dh: 'BPubKey', auth: 'authSecret' };

let h: Harness;
let meId: string;
let me: string;
let other: string;
let seq = 0;

const req = (cookie: string, method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  h.app.inject({ method, url: `/api/v1/admin${url}`, headers: { cookie, origin: CONSOLE_ORIGIN }, ...(payload ? { payload } : {}) });
const subs = () => h.db.select().from(pushSubscriptions);
// A guest change on a reservation in my branch: one unread 예약 알림 for me.
const guestChange = async (action = 'RESERVATION_CREATE', changes: Record<string, unknown> = {}) => {
  const [r] = await h.db
    .insert(reservations)
    .values({
      reservationCode: `WBJ-PU${String(++seq).padStart(4, '0')}`,
      branchId: BRANCH,
      reservedDate: '2099-02-10',
      slotTime: '18:00:00',
      reservedAt: new Date('2099-02-10T09:00:00Z'),
      pax: 2,
      guestName: 'Guest',
      guestEmail: 'push@example.com',
      guestPhone: '+14155550113',
      guestCountryCode: 'US',
      status: 'CONFIRMED',
      depositStatus: 'NA',
      depositAmount: '0',
    })
    .returning();
  await h.db.insert(activityLogs).values({
    actorType: 'GUEST',
    action,
    changesJson: changes,
    targetType: 'RESERVATION',
    targetId: r!.id,
    targetSummary: `${r!.reservationCode} Guest 2명`,
  });
  return r!;
};

describe('web push on', () => {
  beforeAll(async () => {
    h = await startHarness({ env: VAPID });
    meId = await createAdmin(h, 'ADMIN', [BRANCH]);
    me = await sessionCookie(h, meId);
    other = await sessionCookie(h, await createAdmin(h, 'ADMIN', [BRANCH]));
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    send.mockReset();
    await h.db.delete(pushSubscriptions);
  });

  it('serves the public key and saves, moves and deletes subscriptions (push services only, own only)', async () => {
    expect((await req(me, 'GET', '/push/config')).json().data).toEqual({ publicKey: VAPID.VAPID_PUBLIC_KEY });
    expect((await req(me, 'PUT', '/push/subscription', { endpoint: 'https://evil.example.com/x', keys })).statusCode).toBe(400);
    expect((await req(me, 'PUT', '/push/subscription', { endpoint: 'http://fcm.googleapis.com/x', keys })).statusCode).toBe(400);

    expect((await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('a'), keys })).statusCode).toBe(204);
    expect((await req(me, 'PUT', '/push/subscription', { endpoint: 'https://web.push.apple.com/b', keys })).statusCode).toBe(204);
    expect(await subs()).toHaveLength(2);

    // Not mine: the other admin cannot delete it.
    expect((await req(other, 'DELETE', '/push/subscription', { endpoint: endpoint('a') })).statusCode).toBe(204);
    expect(await subs()).toHaveLength(2);
    expect((await req(me, 'DELETE', '/push/subscription', { endpoint: endpoint('a') })).statusCode).toBe(204);
    expect((await subs()).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/b']);

    // The same device saved by another login moves to that session.
    await req(other, 'PUT', '/push/subscription', { endpoint: 'https://web.push.apple.com/b', keys });
    const [row] = await subs();
    const [sess] = await h.db.select().from(adminSessions).where(eq(adminSessions.id, row!.sessionId));
    expect(sess!.userId).not.toBe(meId);
  });

  it('pushes a new alert once with title, body, url and the header count; own session only while active', async () => {
    await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('c'), keys });
    const r = await guestChange();
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    await runPushCycle(h.db, h.clock, PUSH, logger, 'dev');
    expect(send).toHaveBeenCalledTimes(1);
    const [target, payload, options] = send.mock.calls[0]!;
    expect(target).toEqual({ endpoint: endpoint('c'), keys });
    const p = JSON.parse(payload as string);
    // Same text as the Telegram message: "{emoji} [{지점}] {title}", then its dash lines.
    expect(p.title).toBe('[DEV] 🟢 [중앙점] 신규 예약');
    expect(p.body).toBe(`- 예약번호: ${r.reservationCode}\n- 방문일: 2099-02-10 (화) 6:00 PM\n- 이름: Guest\n- 인원: 2명`);
    expect(p.url).toBe(`/reservations/${r.id}`);
    expect(p.count).toBeGreaterThanOrEqual(1);
    expect(options).toMatchObject({ vapidDetails: PUSH });

    // Already pushed: nothing new, no second push.
    await runPushCycle(h.db, h.clock, PUSH, logger, 'dev');
    expect(send).toHaveBeenCalledTimes(1);

    // Logged out (session revoked): no push for a later alert.
    const [row] = await subs();
    await h.db.update(adminSessions).set({ revokedAt: h.clock.now() }).where(eq(adminSessions.id, row!.sessionId));
    await guestChange();
    await runPushCycle(h.db, h.clock, PUSH, logger, 'dev');
    expect(send).toHaveBeenCalledTimes(1);
    me = await sessionCookie(h, meId);
  });

  it.each([
    ['RESERVATION_UPDATE', {}, '🟡 [중앙점] 예약 변경'],
    ['RESERVATION_CANCEL', {}, '🔴 [중앙점] 예약 취소'],
    ['RESERVATION_TRANSFER', {}, '🟢 [중앙점] 신규 예약'],
    ['RESERVATION_STATUS_CHANGE', { status: { before: 'CONFIRMED', after: 'NO_SHOW' } }, '⚫ [중앙점] 노쇼'],
    ['RESERVATION_STATUS_CHANGE', { status: { before: 'CANCELLED', after: 'CONFIRMED' } }, '🟢 [중앙점] 취소 복구'],
  ])('titles a %s push like its Telegram message (%j)', async (action, changes, title) => {
    await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('t'), keys });
    const r = await guestChange(action, changes);
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    await runPushCycle(h.db, h.clock, PUSH, logger, 'prod');
    const p = JSON.parse(send.mock.calls[0]![1] as string);
    expect(p.title).toBe(title);
    expect(p.body).toMatch(new RegExp(`^- 예약번호: ${r.reservationCode}\n`));
  });

  it('pushes a branch transfer as 예약 취소 on the old reservation, with the branch channel line', async () => {
    await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('tr'), keys });
    const r = await guestChange('RESERVATION_TRANSFER');
    await h.db
      .update(activityLogs)
      .set({ changesJson: { fromReservationId: r.id, branchId: { before: BRANCH, after: BRANCH } } })
      .where(eq(activityLogs.targetId, r.id));
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    await runPushCycle(h.db, h.clock, PUSH, logger, 'prod');
    const p = JSON.parse(send.mock.calls[0]![1] as string);
    expect(p.title).toBe('🔴 [중앙점] 예약 취소');
    expect(p.body).toMatch(/\n- 사유: .+으로 이동$/);
  });

  it('deletes a gone subscription (410/404) and keeps it on other errors without throwing', async () => {
    await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('gone'), keys });
    await req(other, 'PUT', '/push/subscription', { endpoint: endpoint('flaky'), keys });
    await guestChange();
    send.mockImplementation(async (s) => {
      throw Object.assign(new Error('push failed'), { statusCode: s.endpoint.endsWith('gone') ? 410 : 403, body: 'BadJwtToken' });
    });
    await expect(runPushCycle(h.db, h.clock, PUSH, logger, 'prod')).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    // The push service's reason is logged with the host, for the 403 a wrong key gets.
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.objectContaining({ status: 403, host: 'fcm.googleapis.com', body: 'BadJwtToken' }),
      'web push send failed',
    );
    expect((await subs()).map((s) => s.endpoint)).toEqual([endpoint('flaky')]);
  });

  it('pushes after an app event (debounced)', async () => {
    await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('e'), keys });
    await guestChange();
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    h.eventBus.emit({ type: 'RESERVATION_CHANGED', occurredAt: new Date().toISOString() });
    h.eventBus.emit({ type: 'NOTIFICATION_CHANGED', occurredAt: new Date().toISOString() });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: PUSH_DEBOUNCE_MS + 3000 });
  });
});

describe.each([
  ['without VAPID keys', {}],
  // Keys of two different pairs: every push service would answer 403.
  ['when the VAPID keys are not one pair', { ...VAPID, VAPID_PUBLIC_KEY: createECDH('prime256v1').generateKeys('base64url') }],
])('web push off %s', (_, env) => {
  beforeAll(async () => {
    h = await startHarness({ env });
    me = await sessionCookie(h, await createAdmin(h, 'ADMIN', [BRANCH]));
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });

  it('reports no key, refuses subscriptions and sends nothing on events', async () => {
    send.mockReset();
    expect((await req(me, 'GET', '/push/config')).json().data).toEqual({ publicKey: null });
    const res = await req(me, 'PUT', '/push/subscription', { endpoint: endpoint('x'), keys });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('PUSH_DISABLED');
    await guestChange();
    h.eventBus.emit({ type: 'RESERVATION_CHANGED', occurredAt: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, PUSH_DEBOUNCE_MS + 500));
    expect(send).not.toHaveBeenCalled();
  });
});
