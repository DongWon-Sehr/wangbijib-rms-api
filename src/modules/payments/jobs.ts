import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { reservationPayments, reservations } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { processOutboxBatch, type OutboxDeps } from '../notifications/outbox.js';
import { enqueueDepositVoid } from './deposit-actions.js';

// Expires PENDING_PAYMENT reservations and CREATED INCREMENTAL orders past the payment TTL (PAYMENT_TTL_MS, set at creation).
export async function expirePendingPaymentsJob(
  db: Db,
  clock: ClockPort,
  eventBus: AppEventBus,
): Promise<{ expiredReservations: number; expiredIncremental: number }> {
  const now = clock.now();

  const expiredRes = await db
    .update(reservations)
    .set({
      status: 'EXPIRED',
      depositStatus: 'EXPIRED',
      pendingExpiresAt: null,
      version: sql`${reservations.version} + 1`,
      updatedAt: now,
    })
    .where(and(eq(reservations.status, 'PENDING_PAYMENT'), lte(reservations.pendingExpiresAt, now)))
    .returning({ id: reservations.id, branchId: reservations.branchId, code: reservations.reservationCode });

  for (const r of expiredRes) {
    await db
      .update(reservationPayments)
      .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
      .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.status, 'CREATED')));
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'RESERVATION_EXPIRE',
      targetType: 'RESERVATION',
      targetId: r.id,
      targetSummary: r.code,
      details: 'Payment TTL expired',
    });
    eventBus.emit({
      type: 'RESERVATION_CHANGED',
      branchId: r.branchId,
      reservationId: r.id,
      changeType: 'CANCELLED',
      occurredAt: now.toISOString(),
    });
  }

  const expiredInc = await db
    .update(reservationPayments)
    .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
    .where(
      and(
        eq(reservationPayments.paymentKind, 'INCREMENTAL'),
        eq(reservationPayments.status, 'CREATED'),
        isNotNull(reservationPayments.pendingExpiresAt),
        lte(reservationPayments.pendingExpiresAt, now),
      ),
    )
    .returning({
      id: reservationPayments.id,
      reservationId: reservationPayments.reservationId,
      authorizedAmount: reservationPayments.authorizedAmount,
    });

  // backend-architecture.md 6.2 ②: only the replacement order expires; the confirmed reservation is untouched.
  for (const p of expiredInc) {
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_EXPIRE',
      targetType: 'PAYMENT',
      targetId: p.id,
      targetSummary: `reservation ${p.reservationId} / $${p.authorizedAmount} USD`,
      changes: { status: { before: 'CREATED', after: 'EXPIRED' }, paymentKind: 'INCREMENTAL' },
      details: 'Re-authorization TTL expired',
    });
  }

  return {
    expiredReservations: expiredRes.length,
    expiredIncremental: expiredInc.length,
  };
}

// Auto-voids CONFIRMED + AUTHORIZED deposits from D+2 00:00 KST (no-show window ends D+1 23:59 KST).
export async function autoVoidVisitedDepositsJob(
  db: Db,
  clock: ClockPort,
  outboxDeps: OutboxDeps,
): Promise<number> {
  const now = clock.now();
  const cutoffDateKst = new Date(now.getTime() + 9 * 3600_000 - 2 * 86_400_000)
    .toISOString()
    .slice(0, 10);

  const dueRows = await db
    .select({
      reservation: reservations,
      payment: reservationPayments,
    })
    .from(reservations)
    .innerJoin(
      reservationPayments,
      and(
        eq(reservationPayments.reservationId, reservations.id),
        eq(reservationPayments.status, 'AUTHORIZED'),
      ),
    )
    .where(
      and(
        eq(reservations.status, 'CONFIRMED'),
        eq(reservations.depositStatus, 'AUTHORIZED'),
        lte(reservations.reservedDate, cutoffDateKst),
      ),
    );

  let enqueued = 0;
  for (const row of dueRows) {
    if (!row.payment.authorizationId) continue;
    await enqueueDepositVoid(db, {
      reservationId: row.reservation.id,
      branchId: row.reservation.branchId,
      payment: row.payment,
      notify: 'DEPOSIT_VOIDED',
      now,
    });
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_AUTO_VOID',
      targetType: 'PAYMENT',
      targetId: row.payment.id,
      targetSummary: `${row.reservation.reservationCode} / $${row.payment.authorizedAmount} USD`,
      details: 'Visited (+2d) auto-void',
    });
    enqueued += 1;
  }

  if (enqueued > 0) {
    await processOutboxBatch(outboxDeps, 20);
  }
  return enqueued;
}
