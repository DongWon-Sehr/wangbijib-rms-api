// Console-edited deposit tiers (booking_policy.deposit_tiers, owner 2026.12.26): the tier containing pax pays; not retroactive.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { bookingPolicy, branches, outboxJobs, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { CONSOLE_ORIGIN, createAdmin, DEFAULT_DEPOSIT_TIERS, NINE_PLUS_DEPOSIT_TIERS, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

let h: Harness;
let cookie: string;
let jongno: string;

beforeAll(async () => {
  h = await startHarness(); // 2026-12-24 09:00 KST; migration 0038 default: 5~8 -> $50, 9~19 -> $100 ...
  cookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true));
  jongno = (await h.db.select().from(branches).where(eq(branches.slug, 'jongno')))[0]!.id;
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const call = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) =>
  h.app.inject({ method, url: `/api/v1/admin/reservations${url}`, headers: { cookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() }, payload });
let phone = 0;
const create = async (pax: number, reservedDate = '2026-12-28', slotTime = '18:00') => {
  const res = await call('POST', '', {
    branchId: jongno, reservedDate, slotTime, pax, guestName: 'Small Group', guestEmail: `s${++phone}@example.com`,
    guestPhone: `+1415556${String(1000 + phone)}`, allowOverbooking: true, reason: 'test',
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as { id: string; version: number; depositStatus: string; depositAmountUsd: number };
};
const mailCodes = async (id: string) =>
  (await h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, id))).map((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode);
const count = (codes: Array<string | undefined>, code: string) => codes.filter((c) => c === code).length;
const openRequests = async (id: string) =>
  (await h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, id))).filter((p) => p.paymentKind === 'INCREMENTAL' && p.status === 'CREATED');

describe('deposit tiers', () => {
  it('staff create: 4 owes nothing, 5 owes the set amount; a setting change is not retroactive; growing into the tier asks for it', async () => {
    const four = await create(4);
    expect(four).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0 });
    const five = await create(5);
    expect(five).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 50 });

    // Tier now 3~8 at $70: the existing 4-pax booking keeps $0 on a date-only edit.
    await h.db.update(bookingPolicy).set({ depositTiers: [{ minPax: 3, maxPax: 8, amountUsd: 70 }, ...NINE_PLUS_DEPOSIT_TIERS] });
    const moved = await call('PATCH', `/${four.id}`, { version: four.version, slotTime: '19:00' });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().data).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0, pendingPaxChange: null });
    expect(await openRequests(four.id)).toHaveLength(0);

    // A pax change uses the current setting: 4 -> 6 asks for $70 first.
    const grown = await call('PATCH', `/${four.id}`, { version: moved.json().data.version, pax: 6 });
    expect(grown.statusCode, grown.body).toBe(200);
    expect(grown.json().data).toMatchObject({ pax: 4, pendingPaxChange: { pax: 6, depositAmountUsd: 70 } });

    // No 3~8 row: deposit starts at 9 again; a gap (no 20~29 row) owes nothing either.
    await h.db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS.filter((t) => t.minPax !== 20) });
    expect(await create(8)).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0 });
    expect(await create(25)).toMatchObject({ depositStatus: 'NA', depositAmountUsd: 0 });
    expect(await create(30)).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 300 });
  });

  it('a smaller party never asks for a deposit: existing NA 7 -> 5 (staff) and 7 -> 6 (guest, within 2 hours) apply and stay NA', async () => {
    await h.db.update(bookingPolicy).set({ depositTiers: NINE_PLUS_DEPOSIT_TIERS });
    const later = await create(7); // booked before the tier: NA
    const today = await create(7, '2026-12-24', '18:30');
    const guest = await create(7, '2026-12-24', '18:30');
    await h.db.update(bookingPolicy).set({ depositTiers: DEFAULT_DEPOSIT_TIERS });
    h.clock.set(new Date('2026-12-24T17:00:00+09:00').toISOString()); // visit 18:30 is 1.5 hours away

    for (const r of [later, today]) {
      const res = await call('PATCH', `/${r.id}`, { version: r.version, pax: 5, allowOverbooking: true, reason: 'test' });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toMatchObject({ pax: 5, depositStatus: 'NA', depositAmountUsd: 0, pendingPaxChange: null });
      expect(await openRequests(r.id)).toHaveLength(0);
      const codes = (await h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, r.id))).map((j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode);
      expect(codes).not.toContain('PAX_INCREASE_REQUESTED');
      expect(codes).not.toContain('DEPOSIT_REQUESTED');
    }

    const [row] = await h.db.select().from(reservations).where(eq(reservations.id, guest.id));
    const token = issueManageToken(fixtureEnvSource.MANAGE_TOKEN_SECRET!, row!.id, row!.manageTokenVersion);
    const res = await h.app.inject({ method: 'PATCH', url: `/api/v1/public/manage/${token}`, payload: { version: guest.version, pax: 6 } });
    expect(res.statusCode, res.body).toBe(200);
    const [after] = await h.db.select().from(reservations).where(eq(reservations.id, guest.id));
    expect(after).toMatchObject({ pax: 6, depositStatus: 'NA', depositAmount: '0.00' });
    h.clock.set(new Date('2026-12-24T09:00:00+09:00').toISOString());
  });

  it('compares amounts, not tier order: more guests into a cheaper tier keep what is held or owed; fewer guests lower an unpaid one', async () => {
    // Dipping table: 9~11 $100, 12~15 $60, 16~19 $150.
    const dipping = [{ minPax: 9, maxPax: 11, amountUsd: 100 }, { minPax: 12, maxPax: 15, amountUsd: 60 }, { minPax: 16, maxPax: 19, amountUsd: 150 }];
    await h.db.update(bookingPolicy).set({ depositTiers: dipping });
    const held = await create(9);
    await h.db.update(reservations).set({ status: 'CONFIRMED', depositStatus: 'AUTHORIZED', depositAmount: '100.00' }).where(eq(reservations.id, held.id));
    const up = await call('PATCH', `/${held.id}`, { version: held.version, pax: 12, allowOverbooking: true, reason: 'test' });
    expect(up.statusCode, up.body).toBe(200);
    expect(up.json().data).toMatchObject({ pax: 12, depositStatus: 'AUTHORIZED', depositAmountUsd: 100, pendingPaxChange: null });
    expect(await openRequests(held.id)).toHaveLength(0);

    const owed = await create(9); // DEPOSIT_PENDING $100
    expect(owed).toMatchObject({ depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100 });
    const owedUp = await call('PATCH', `/${owed.id}`, { version: owed.version, pax: 12, allowOverbooking: true, reason: 'test' });
    expect(owedUp.json().data).toMatchObject({ pax: 12, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100 });
    // 16 owes $150 > $100: staff ask for it; the size and amount wait for payment (payment-and-deposit-policy.md 3.4.1).
    const owedUp2 = await call('PATCH', `/${owed.id}`, { version: owedUp.json().data.version, pax: 16, allowOverbooking: true, reason: 'test' });
    expect(owedUp2.json().data).toMatchObject({ pax: 12, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 100, pendingPaxChange: { pax: 16, depositAmountUsd: 150 } });
    // Same amount (9 -> 12): ordinary change mail. Raised (12 -> 16): one deposit-change mail in its place, no request re-send.
    let codes = await mailCodes(owed.id);
    expect([count(codes, 'BOOKING_MODIFIED'), count(codes, 'DEPOSIT_AMOUNT_CHANGED'), count(codes, 'DEPOSIT_REQUESTED')]).toEqual([1, 1, 1]);

    // Fewer guests: 16 -> 12 lowers it to $60; 12 -> 10 ($100 tier) never raises it back; 10 -> 8 (no tier) drops it.
    const big = await create(16); // DEPOSIT_PENDING $150
    const down = await call('PATCH', `/${big.id}`, { version: big.version, pax: 12, allowOverbooking: true, reason: 'test' });
    expect(down.json().data).toMatchObject({ pax: 12, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 60 });
    const down2 = await call('PATCH', `/${big.id}`, { version: down.json().data.version, pax: 10, allowOverbooking: true, reason: 'test' });
    expect(down2.json().data).toMatchObject({ pax: 10, depositStatus: 'DEPOSIT_PENDING', depositAmountUsd: 60 });
    const gone = await call('PATCH', `/${big.id}`, { version: down2.json().data.version, pax: 8, allowOverbooking: true, reason: 'test' });
    expect(gone.json().data).toMatchObject({ pax: 8, depositStatus: 'NA', depositAmountUsd: 0 });
    expect(await openRequests(big.id)).toHaveLength(0);
    // Decreases never mail a deposit: each gets only the change mail.
    codes = await mailCodes(big.id);
    expect([count(codes, 'BOOKING_MODIFIED'), count(codes, 'DEPOSIT_AMOUNT_CHANGED')]).toEqual([3, 0]);
  });
});
