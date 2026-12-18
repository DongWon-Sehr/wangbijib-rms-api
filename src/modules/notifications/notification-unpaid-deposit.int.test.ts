// 시스템 알림 (bell) unpaidDeposits items and who sees pendingApprovalUsers (reservation-api.md 6.2).
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUsers, outboxJobs, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const OTHER_BRANCH = '72ea69fb-bacd-4c02-ac99-38ca087cdad1';
let h: Harness; // clock 2026-12-24 09:00 KST
let manager: string;

beforeAll(async () => {
  h = await startHarness();
  manager = await sessionCookie(h, await createAdmin(h, 'MANAGER', [BRANCH]));
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const call = (cookie: string, method: 'GET' | 'DELETE', url: string) =>
  h.app.inject({ method, url: `/api/v1/admin/notifications${url}`, headers: { cookie, origin: CONSOLE_ORIGIN } });
const items = async (cookie: string, q = '') =>
  (await call(cookie, 'GET', `/items${q}`)).json().data.items as { id: string; category: string; summary: string; reservationId: string | null }[];

let n = 0;
const unpaid = async (code: string, reservedDate: string, depositStatus: 'DEPOSIT_PENDING' | 'AUTH_FAILED', branchId = BRANCH) =>
  (
    await h.db
      .insert(reservations)
      .values({
        reservationCode: code,
        branchId,
        reservedDate,
        slotTime: '18:00:00',
        reservedAt: new Date(`${reservedDate}T09:00:00Z`),
        pax: 10,
        guestName: `Guest${++n}`,
        guestEmail: `g${n}@example.com`,
        guestPhone: '+14155550111',
        // Imported rows (legacy marker): only those whose payment-link mail went out are the guest's to pay.
        ...(depositStatus === 'DEPOSIT_PENDING' ? { privateNotes: LEGACY_PRIVATE_NOTE_MARKER } : {}),
        guestCountryCode: 'US',
        status: 'CONFIRMED',
        depositStatus,
        depositAmount: '100.00',
      })
      .returning()
  )[0]!;
const failedHold = (reservationId: string, stopped = false) =>
  h.db.insert(reservationPayments).values({
    reservationId,
    provider: 'stripe',
    authorizedAmount: '100.00',
    status: 'FAILED',
    rawPayload: stopped ? { error: 'outage', holdRetryStopped: true } : { error: 'declined' },
  });

describe('bell unpaidDeposits', () => {
  it('two summaries by the auto-cancel rule, branch scope, gone after payment / cancel / dismiss', async () => {
    // Guest can pay: legacy row whose payment-link mail was queued; refused hold before the deadline.
    const legacyMailed = await unpaid('WBJ-UD0001', '2027-01-10', 'DEPOSIT_PENDING');
    await h.db.insert(outboxJobs).values({
      jobType: 'EMAIL_SEND',
      reservationId: legacyMailed.id,
      payloadJson: {},
      requestKey: `legacy-deposit-pending:${legacyMailed.id}`,
    });
    const refused = await unpaid('WBJ-UD0002', '2027-01-10', 'AUTH_FAILED');
    await failedHold(refused.id);
    // Staff: legacy without mail; hold stopped for our provider error; deadline (D-2 00:00) passed, visit tomorrow.
    const legacyManual = await unpaid('WBJ-UD0003', '2027-01-10', 'DEPOSIT_PENDING');
    const stopped = await unpaid('WBJ-UD0004', '2026-12-25', 'AUTH_FAILED');
    await failedHold(stopped.id, true);
    const lateLegacy = await unpaid('WBJ-UD0005', '2026-12-25', 'DEPOSIT_PENDING');
    // Not shown: visit passed, other branch.
    await unpaid('WBJ-UD0006', '2026-12-23', 'DEPOSIT_PENDING');
    await unpaid('WBJ-UD0007', '2027-01-10', 'DEPOSIT_PENDING', OTHER_BRANCH);

    const got = Object.fromEntries((await items(manager, '?category=unpaidDeposits')).map((i) => [i.id, i]));
    expect(Object.keys(got).sort()).toEqual(
      [legacyMailed, refused, legacyManual, stopped, lateLegacy].map((r) => `deposit:${r.id}`).sort(),
    );
    expect(got[`deposit:${legacyMailed.id}`]).toMatchObject({
      category: 'unpaidDeposits',
      reservationId: legacyMailed.id,
      summary: '예약금 미결제 — WBJ-UD0001 (Guest1) · 기한 01/07 23:59 · 미결제 시 자동 취소',
    });
    expect(got[`deposit:${refused.id}`]!.summary).toBe('예약금 미결제 — WBJ-UD0002 (Guest2) · 기한 01/07 23:59 · 미결제 시 자동 취소');
    for (const r of [legacyManual, stopped, lateLegacy]) {
      expect(got[`deposit:${r.id}`]!.summary).toBe(`예약금 미결제 — ${r.reservationCode} (${r.guestName}) · 직원 연락 필요`);
    }
    expect((await call(manager, 'GET', '/counts')).json().data.counts.unpaidDeposits).toBe(5);

    await h.db.update(reservations).set({ depositStatus: 'AUTHORIZED' }).where(eq(reservations.id, refused.id));
    await h.db.update(reservations).set({ status: 'CANCELLED' }).where(eq(reservations.id, legacyManual.id));
    expect((await call(manager, 'DELETE', `/items/deposit:${stopped.id}`)).statusCode).toBe(204);
    expect((await items(manager)).map((i) => i.id).sort()).toEqual([`deposit:${legacyMailed.id}`, `deposit:${lateLegacy.id}`].sort());
    expect((await call(manager, 'GET', '/counts')).json().data).toMatchObject({ totalBadgeCount: 2, counts: { unpaidDeposits: 2 } });
  });

  it('pendingApprovalUsers only for ADMIN, the role that can approve', async () => {
    const [u] = await h.db.insert(adminUsers).values({ email: 'wait@wangbijib.test', name: 'wait', approvalStatus: 'PENDING' }).returning();
    const ids = async (role: 'ADMIN' | 'MANAGER' | 'VIEWER') =>
      (await items(await sessionCookie(h, await createAdmin(h, role, [OTHER_BRANCH])), '?category=pendingApprovalUsers')).map((i) => i.id);
    expect(await ids('ADMIN')).toEqual([`user:${u!.id}`]);
    expect(await ids('MANAGER')).toEqual([]);
    expect(await ids('VIEWER')).toEqual([]);
  });
});
