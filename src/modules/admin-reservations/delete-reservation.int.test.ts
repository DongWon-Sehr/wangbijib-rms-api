import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activityLogs,
  branches,
  emailLogs,
  outboxJobs,
  reservationPayments,
  reservationReads,
  reservations,
  telegramLogs,
} from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

// reservation-api.md 6.13 DELETE /admin/reservations/:id: ADMIN hard delete, refused while money is held/kept/being paid.
describe('DELETE /api/v1/admin/reservations/:id (PostgreSQL integration)', () => {
  let h: Harness;
  let branchId: string;
  let admin: string;
  let manager: string;
  let viewer: string;
  let seq = 0;

  beforeAll(async () => {
    h = await startHarness();
    const [b] = await h.db.select().from(branches).where(eq(branches.slug, 'jongno'));
    branchId = b!.id;
    admin = await createAdmin(h, 'ADMIN');
    manager = await createAdmin(h, 'MANAGER', [branchId]);
    viewer = await createAdmin(h, 'VIEWER', [branchId]);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  async function insertReservation(over: Partial<typeof reservations.$inferInsert> = {}) {
    seq += 1;
    const [r] = await h.db
      .insert(reservations)
      .values({
        reservationCode: `DEL${String(seq).padStart(5, '0')}`,
        branchId,
        reservedDate: '2026-12-28',
        slotTime: '18:00',
        reservedAt: new Date('2026-12-28T09:00:00.000Z'),
        pax: 2,
        guestName: `Delete Guest ${seq}`,
        guestEmail: `del-${seq}@example.com`,
        guestPhone: `+1415555${String(2000 + seq)}`,
        status: 'CONFIRMED',
        ...over,
      })
      .returning();
    return r!;
  }

  const insertPayment = (reservationId: string, over: Partial<typeof reservationPayments.$inferInsert>) =>
    h.db
      .insert(reservationPayments)
      .values({ reservationId, authorizedAmount: '40.00', ...over })
      .returning()
      .then((rows) => rows[0]!);

  async function del(id: string, userId = admin) {
    return h.app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/reservations/${id}`,
      headers: { cookie: await sessionCookie(h, userId), origin: CONSOLE_ORIGIN },
    });
  }

  it('ADMIN deletes a reservation with its payments, logs, jobs and reads; audit row has no guest PII', async () => {
    const r = await insertReservation({ depositStatus: 'VOIDED' });
    const pay = await insertPayment(r.id, { status: 'VOIDED', authorizationId: `AUTH-${r.id}` });
    await h.db.insert(emailLogs).values({ reservationId: r.id, recipientEmail: r.guestEmail, subject: `Hi ${r.guestName}`, status: 'SENT' });
    await h.db.insert(telegramLogs).values({ reservationId: r.id, targetType: 'BRANCH', chatId: '1', eventType: 'BOOKING_CREATED', status: 'SENT' });
    await h.db.insert(outboxJobs).values([
      { jobType: 'EMAIL_SEND', reservationId: r.id, payloadJson: {}, requestKey: `email:${r.id}` },
      { jobType: 'PAYMENT_VOID', reservationId: r.id, paymentId: pay.id, payloadJson: {}, requestKey: `void:${pay.id}`, status: 'DONE' },
    ]);
    await h.db.insert(reservationReads).values({ userId: manager, reservationId: r.id });
    await h.db.insert(activityLogs).values([
      {
        actorType: 'GUEST',
        actorEmail: r.guestEmail,
        actorName: r.guestName,
        ip: '10.0.0.1',
        action: 'RESERVATION_CREATE',
        targetType: 'RESERVATION',
        targetId: r.id,
        targetSummary: `${r.reservationCode} / ${r.guestName} (2)`,
        changesJson: { guestEmail: r.guestEmail },
      },
    ]);

    const res = await del(r.id);
    expect(res.statusCode).toBe(204);

    expect(await h.db.select().from(reservations).where(eq(reservations.id, r.id))).toEqual([]);
    expect(await h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, r.id))).toEqual([]);
    expect(await h.db.select().from(emailLogs).where(eq(emailLogs.recipientEmail, r.guestEmail))).toEqual([]);
    expect(await h.db.select().from(telegramLogs).where(eq(telegramLogs.reservationId, r.id))).toEqual([]);
    expect(await h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, r.id))).toEqual([]);
    expect(await h.db.select().from(reservationReads).where(eq(reservationReads.reservationId, r.id))).toEqual([]);

    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.targetId, r.id));
    const audit = logs.find((l) => l.action === 'RESERVATION_DELETE');
    expect(audit).toMatchObject({
      actorType: 'ADMIN',
      actorId: admin,
      targetType: 'RESERVATION',
      targetSummary: `${r.reservationCode} / 2026-12-28 18:00 (2)`,
      changesJson: {
        reservationCode: r.reservationCode,
        branchId,
        reservedDate: '2026-12-28',
        slotTime: '18:00',
        pax: 2,
        status: 'CONFIRMED',
        depositStatus: 'VOIDED',
        payments: [{ provider: 'paypal', status: 'VOIDED', authorizedAmount: '40.00', authorizationId: `AUTH-${r.id}` }],
      },
    });
    // No guest PII survives in any audit row of the deleted reservation.
    const dump = JSON.stringify(logs);
    expect(dump).not.toContain(r.guestName);
    expect(dump).not.toContain(r.guestEmail);

    // Gone from the console list; a second delete is 404.
    const list = await h.app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations?search=${r.reservationCode}`,
      headers: { cookie: await sessionCookie(h, admin) },
    });
    expect(list.json().data).toEqual([]);
    expect((await del(r.id)).statusCode).toBe(404);
  });

  it('MANAGER and VIEWER get 403 FORBIDDEN; the row stays', async () => {
    const r = await insertReservation();
    for (const u of [manager, viewer]) {
      const res = await del(r.id, u);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect(await h.db.select().from(reservations).where(eq(reservations.id, r.id))).toHaveLength(1);
  });

  it('refuses with 409 CONFLICT + reason while money is held, kept or being paid', async () => {
    const future = new Date(h.clock.now().getTime() + 10 * 60_000);
    const cases: Array<[Partial<typeof reservationPayments.$inferInsert>, string]> = [
      [{ status: 'AUTHORIZED' }, 'DEPOSIT_HELD'],
      [{ status: 'CARD_SAVED', provider: 'stripe' }, 'DEPOSIT_HELD'],
      [{ status: 'VOID_PENDING' }, 'DEPOSIT_HELD'],
      [{ status: 'CAPTURED', capturedAmount: '40.00' }, 'DEPOSIT_CAPTURED'],
      [{ status: 'PARTIALLY_REFUNDED', capturedAmount: '40.00', refundedAmount: '20.00' }, 'DEPOSIT_CAPTURED'],
      [{ status: 'CAPTURED', provider: 'legacy_squarespace', capturedAmount: '40.00' }, 'LEGACY_REFUND_REQUIRED'],
      [{ status: 'CREATED', paymentKind: 'INCREMENTAL', pendingExpiresAt: future }, 'CHECKOUT_IN_PROGRESS'],
    ];
    for (const [pay, reason] of cases) {
      const r = await insertReservation();
      await insertPayment(r.id, pay);
      const res = await del(r.id);
      expect([pay.status, res.statusCode, res.json().error.code, res.json().error.details?.reason]).toEqual([pay.status, 409, 'CONFLICT', reason]);
      expect(await h.db.select().from(reservations).where(eq(reservations.id, r.id))).toHaveLength(1);
    }
  });

  it('refuses while a deposit job is in flight; deletes settled deposits and lapsed checkouts', async () => {
    const busy = await insertReservation({ depositStatus: 'CAPTURE_DECLINED' });
    const p = await insertPayment(busy.id, { status: 'CAPTURE_DECLINED' });
    await h.db.insert(outboxJobs).values({ jobType: 'PAYMENT_CAPTURE', reservationId: busy.id, paymentId: p.id, payloadJson: {}, requestKey: `cap:${p.id}` });
    const res = await del(busy.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('DEPOSIT_JOB_IN_PROGRESS');

    const past = new Date(h.clock.now().getTime() - 60_000);
    for (const pay of [
      { status: 'REFUNDED' as const, capturedAmount: '40.00', capturedAt: past, refundedAmount: '40.00', providerFee: '0' },
      { status: 'EXPIRED' as const },
      { status: 'CREATED' as const, paymentKind: 'INCREMENTAL' as const, pendingExpiresAt: past },
    ]) {
      const r = await insertReservation({ status: 'CANCELLED', cancelledAt: past });
      await insertPayment(r.id, pay);
      expect([pay.status, (await del(r.id)).statusCode]).toEqual([pay.status, 204]);
    }
  });

  it('PENDING_PAYMENT / EXPIRED holds are not staff-visible: 404', async () => {
    const r = await insertReservation({ status: 'PENDING_PAYMENT', pendingExpiresAt: new Date(h.clock.now().getTime() + 600_000) });
    expect((await del(r.id)).statusCode).toBe(404);
    expect((await del(randomUUID())).statusCode).toBe(404);
  });

  it('deleting one side of a branch transfer keeps the other and clears its link', async () => {
    const from = await insertReservation({ status: 'CANCELLED', cancelReason: 'BRANCH_TRANSFER', cancelledAt: h.clock.now() });
    const to = await insertReservation({ transferredFromReservationId: from.id });
    await h.db.update(reservations).set({ transferredToReservationId: to.id }).where(eq(reservations.id, from.id));

    expect((await del(to.id)).statusCode).toBe(204);
    const [left] = await h.db.select().from(reservations).where(and(eq(reservations.id, from.id)));
    expect(left?.transferredToReservationId).toBeNull();

    const again = await insertReservation({ transferredFromReservationId: from.id });
    expect((await del(from.id)).statusCode).toBe(204);
    const [kept] = await h.db.select().from(reservations).where(eq(reservations.id, again.id));
    expect(kept?.transferredFromReservationId).toBeNull();
  });
});
