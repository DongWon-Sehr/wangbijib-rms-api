import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  activityLogs,
  adminUsers,
  branches,
  emailLogs,
  mailTemplates,
  reservations,
  userBranchPermissions,
} from '../../infra/db/schema/index.js';
import { createAdminSession } from '../auth/session.js';
import { seedDatabase } from '../branches/seed.js';

// 변경 문의 중 marker: reservations.transfer_requested_at (data-model.md 3.2, admin API 6.x transfer-request).
describe('Branch-change request marker (PostgreSQL integration)', () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let adminCookie: string;
  let viewerCookie: string;
  let jongnoId: string;
  let centralId: string;
  let centralNameKo: string;
  let altTplId: string;
  let plainTplId: string;
  const env = loadEnv(fixtureEnvSource);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    await seedDatabase(db, null);
    // 2030-06-01 09:00 KST: kept ahead of real time, because outbox jobs are due at the DB's now() and the worker compares with this clock
    const clock = new FixedClockAdapter('2030-06-01T00:00:00.000Z');
    app = await buildApp({ env, db, checkDb: database.ping, adapters: { clock, oauth: new FakeOAuthAdapter() }, logger: false });

    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno')).limit(1);
    const [central] = await db.select().from(branches).where(eq(branches.slug, 'myeongdong-central')).limit(1);
    jongnoId = jongno!.id;
    centralId = central!.id;
    centralNameKo = central!.nameI18n.ko!;

    const [alt] = await db
      .insert(mailTemplates)
      .values({ name: 'Move?', subject: 'Move to {{altBranchNameEn}}?', bodyHtml: '<p>hi</p>', requiresAltBranch: true })
      .returning();
    const [plain] = await db
      .insert(mailTemplates)
      .values({ name: 'Plain', subject: 'Hello', bodyHtml: '<p>hi</p>', requiresAltBranch: false })
      .returning();
    altTplId = alt!.id;
    plainTplId = plain!.id;

    const [admin] = await db
      .insert(adminUsers)
      .values({ email: 'admin@w.com', name: 'Admin', role: 'ADMIN', approvalStatus: 'APPROVED' })
      .returning();
    const [viewer] = await db
      .insert(adminUsers)
      .values({ email: 'view@w.com', name: 'Viewer', role: 'VIEWER', approvalStatus: 'APPROVED' })
      .returning();
    await db.insert(userBranchPermissions).values({ userId: viewer!.id, branchId: jongnoId });
    const now = clock.now();
    adminCookie = `${env.SESSION_COOKIE_NAME}=${(await createAdminSession(db, { userId: admin!.id, now })).rawToken}`;
    viewerCookie = `${env.SESSION_COOKIE_NAME}=${(await createAdminSession(db, { userId: viewer!.id, now })).rawToken}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  const headers = (cookie = adminCookie, extra: Record<string, string> = {}) => ({ cookie, origin: env.CONSOLE_ORIGIN, ...extra });
  let seq = 0;
  const create = async () => {
    seq += 1;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: headers(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: {
        branchId: jongnoId,
        reservedDate: `2030-06-${10 + seq}`, // one per date: a slot holds one team
        slotTime: '18:00',
        pax: 2,
        guestName: `Guest ${"abcdefgh"[seq]}`,
        guestEmail: `guest${seq}@example.com`,
        guestPhone: `+1415555${String(1000 + seq)}`,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string; version: number };
  };
  const send = (id: string, templateId: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${id}/email/send-template`,
      headers: headers(),
      payload: { templateId, altBranchId: centralId },
    });
  const detail = async (id: string) =>
    (await app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${id}`, headers: headers() })).json().data;
  const marker = async (id: string) =>
    (await db.select({ at: reservations.transferRequestedAt }).from(reservations).where(eq(reservations.id, id)))[0]!.at;
  const listFlagged = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/reservations?transferRequested=true&pageSize=200', headers: headers() });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as Array<{ id: string; transferRequestedAt: string | null }>).map((r) => r.id);
  };

  it('sets the marker only for a requiresAltBranch template, lists it, and clears it manually (idempotent, logged)', async () => {
    const r = await create();
    expect((await send(r.id, plainTplId)).statusCode).toBe(200);
    expect((await detail(r.id)).transferRequestedAt).toBeNull();

    expect((await send(r.id, altTplId)).statusCode).toBe(200);
    const d = await detail(r.id);
    expect(d.transferRequestedAt).toBe('2030-06-01T00:00:00.000Z');
    expect(d.status).toBe('CONFIRMED');
    expect(d.version).toBe(r.version); // marker never bumps version
    // The offered branch is kept on the mail log (newest first: alt-branch send, plain send, booking confirmation).
    expect(d.emailLogs.map((l: { altBranchId: string | null }) => l.altBranchId)).toEqual([centralId, null, null]);
    expect(await listFlagged()).toEqual([r.id]);

    const denied = await app.inject({ method: 'DELETE', url: `/api/v1/admin/reservations/${r.id}/transfer-request`, headers: headers(viewerCookie) });
    expect(denied.statusCode).toBe(403);

    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'DELETE', url: `/api/v1/admin/reservations/${r.id}/transfer-request`, headers: headers() });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.transferRequestedAt).toBeNull();
    }
    const logs = await db.select().from(activityLogs).where(eq(activityLogs.action, 'RESERVATION_TRANSFER_REQUEST_CLEAR'));
    expect(logs.map((l) => l.targetId)).toEqual([r.id]);
    expect(await listFlagged()).toEqual([]);
  });

  it('names the offered branch in list, detail, duplicate groups and calendar, also for staff without access to it', async () => {
    const r = await create();
    const twin = await create(); // same phone as r: a duplicate group
    await db.update(reservations).set({ guestPhone: '+14155559999' }).where(inArray(reservations.id, [r.id, twin.id]));
    const { reservedDate } = await detail(r.id);
    const names = async () => {
      const get = async (path: string) => {
        const res = await app.inject({ method: 'GET', url: `/api/v1/admin/${path}`, headers: headers(viewerCookie) });
        expect(res.statusCode, res.body).toBe(200);
        return res.json().data;
      };
      type Row = { id: string; transferRequestedBranchNameKo: string | null };
      const pick = (rows: Row[]) => rows.find((x) => x.id === r.id)!.transferRequestedBranchNameKo;
      const day = await get(`calendar?view=day&dateFrom=${reservedDate}&dateTo=${reservedDate}`);
      const groups = (await get('reservations/duplicate-groups')) as Array<{ reservations: Row[] }>;
      return {
        list: pick(await get('reservations?pageSize=200')),
        detail: (await get(`reservations/${r.id}`)).transferRequestedBranchNameKo,
        duplicates: pick(groups.flatMap((g) => g.reservations)),
        calendar: pick(day.days[0].slots.flatMap((s: { reservations: Row[] }) => s.reservations)),
      };
    };
    const all = (v: string | null) => ({ list: v, detail: v, duplicates: v, calendar: v });

    expect(await names()).toEqual(all(null));
    expect((await send(r.id, altTplId)).statusCode).toBe(200);
    expect(await names()).toEqual(all(centralNameKo));

    const cleared = await app.inject({ method: 'DELETE', url: `/api/v1/admin/reservations/${r.id}/transfer-request`, headers: headers() });
    expect(cleared.json().data.transferRequestedBranchNameKo).toBeNull();
    expect(await names()).toEqual(all(null));

    // A later inquiry whose mail has no recorded branch must not show the branch of the cleared one.
    const later = new Date('2030-06-02T00:00:00.000Z');
    await db.insert(emailLogs).values({ reservationId: r.id, templateId: altTplId, recipientEmail: 'g@example.com', subject: 'Move?', status: 'SENT', sentAt: later });
    await db.update(reservations).set({ transferRequestedAt: later }).where(eq(reservations.id, r.id));
    expect((await detail(r.id)).transferRequestedAt).toBe(later.toISOString());
    expect(await names()).toEqual(all(null));
    await db.update(reservations).set({ transferRequestedAt: null }).where(eq(reservations.id, r.id));
  });

  it('clears the marker on cancel and on branch transfer (the new reservation starts without it)', async () => {
    const c = await create();
    await send(c.id, altTplId);
    const cancel = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${c.id}/status`,
      headers: headers(),
      payload: { version: c.version, status: 'CANCELLED', reason: 'guest declined' },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(await marker(c.id)).toBeNull();

    const t = await create();
    await send(t.id, altTplId);
    expect(await marker(t.id)).not.toBeNull();
    const moved = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reservations/${t.id}/transfer`,
      headers: headers(adminCookie, { 'idempotency-key': randomUUID() }),
      payload: { version: t.version, targetBranchId: centralId, reason: 'guest accepted' },
    });
    expect(moved.statusCode, moved.body).toBe(201);
    expect(await marker(t.id)).toBeNull();
    expect(moved.json().data.transferRequestedAt).toBeNull();
    expect(await listFlagged()).toEqual([]);
  });

  it('hides a stale marker on a non-CONFIRMED row from the filter and the response', async () => {
    const s = await create();
    await db
      .update(reservations)
      .set({ status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'x', transferRequestedAt: new Date() })
      .where(eq(reservations.id, s.id));
    expect(await listFlagged()).toEqual([]);
    expect((await detail(s.id)).transferRequestedAt).toBeNull();
  });
});
