import { and, eq, inArray, isNotNull, isNull, lte, ne, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { branches, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import {
  cancelUnsentStaffRequestMails,
  processOutboxBatch,
  providerErrorText,
  triggerOutboxImmediate,
  type OutboxDeps,
} from '../notifications/outbox.js';
import { enqueueReservationEventNotifications, type NotificationRuntimeConfig } from '../notifications/service.js';
import { enqueueDepositVoid } from './deposit-actions.js';
import { depositRetryDeadline, owedDepositDeadline, savedCardHoldAt, STAFF_PAX_REQUEST } from './policy.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';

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
      rawPayload: reservationPayments.rawPayload,
    });

  // backend-architecture.md 6.2 ②: only the replacement order expires; the confirmed reservation is untouched.
  for (const p of expiredInc) {
    // A staff request past its deadline: a still-unsent request mail would ask for a size that can no longer be paid.
    if ((p.rawPayload as { requestedBy?: unknown } | null)?.requestedBy === STAFF_PAX_REQUEST) {
      await cancelUnsentStaffRequestMails(db, p.reservationId, now);
    }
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

// Stripe may answer a capture before its fee is known, and sends no later event we use: look the charge up until it is.
// A fee settled in another currency stays NULL (shown as unknown). PayPal's arrives by webhook (handleCaptureCompletedWebhook).
export async function fillMissingStripeFeesJob(db: Db, clock: ClockPort, payment: PaymentProviderPort): Promise<number> {
  const rows = await db
    .select({ id: reservationPayments.id, captureId: reservationPayments.captureId })
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.provider, 'stripe'),
        inArray(reservationPayments.status, ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED']),
        isNotNull(reservationPayments.captureId),
        isNull(reservationPayments.providerFee),
      ),
    );
  let filled = 0;
  let outage: unknown;
  for (const r of rows) {
    try {
      const { providerFeeUsd: fee, netAmountUsd: net } = await payment.getCapture({ captureId: r.captureId! });
      if (fee == null || net == null) continue;
      await db
        .update(reservationPayments)
        .set({ providerFee: fee.toFixed(2), netAmount: net.toFixed(2), updatedAt: clock.now() })
        .where(and(eq(reservationPayments.id, r.id), isNull(reservationPayments.providerFee)));
      filled += 1;
    } catch (err) {
      outage ??= err;
    }
  }
  if (outage) throw outage;
  return filled;
}

// Stripe cards saved at booking (CARD_SAVED): places the hold once the visit is 3 days away, and drops the saved
// card of a reservation that is no longer confirmed (payment-and-deposit-policy.md 3.6).
// Which owed (DEPOSIT_PENDING / AUTH_FAILED) rows the deadline auto-cancels (holdSavedCardsJob); guest and staff wording follows it.
function autoCancelsUnpaid() {
  return and(
    // Staff-requested DEPOSIT_PENDING always (no email: staff passed the link on); an imported one only if the guest
    // got the payment-link mail, the rest are staff's (data-model.md 8.2).
    sql`(${reservations.depositStatus} <> 'DEPOSIT_PENDING' OR position(${LEGACY_PRIVATE_NOTE_MARKER} in coalesce(${reservations.privateNotes}, '')) = 0 OR EXISTS (SELECT 1 FROM outbox_jobs oj WHERE oj.request_key = 'legacy-deposit-pending:' || ${reservations.id}))`,
    // A hold stopped for a provider error (stopSavedCardHold) is staff's to handle, not the guest's fault.
    sql`NOT EXISTS (SELECT 1 FROM reservation_payments rp WHERE rp.reservation_id = ${reservations.id} AND rp.raw_payload->>'holdRetryStopped' = 'true')`,
  );
}

/** An owed reservation that the deadline would cancel if still unpaid (false for staff-handled rows). */
export async function autoCancelsWhenUnpaid(db: Pick<Db, 'select'>, reservationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(and(eq(reservations.id, reservationId), inArray(reservations.depositStatus, ['AUTH_FAILED', 'DEPOSIT_PENDING']), autoCancelsUnpaid()))
    .limit(1);
  return Boolean(row);
}

export async function holdSavedCardsJob(
  db: Db,
  clock: ClockPort,
  payment: PaymentProviderPort,
  notifications: NotificationRuntimeConfig,
): Promise<{ held: number; failed: number; dropped: number; cancelled: number }> {
  const now = clock.now();

  // Cancelled, no-show, expired: nothing was ever held, so there is nothing to release at the provider.
  const droppedIds = await db
    .select({ id: reservationPayments.id, reservationId: reservations.id })
    .from(reservationPayments)
    .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
    .where(and(eq(reservationPayments.status, 'CARD_SAVED'), ne(reservations.status, 'CONFIRMED')));
  for (const d of droppedIds) {
    await db.transaction(async (tx) => {
      await tx
        .update(reservationPayments)
        .set({ status: 'VOIDED', voidedAt: now, updatedAt: now })
        .where(and(eq(reservationPayments.id, d.id), eq(reservationPayments.status, 'CARD_SAVED')));
      await tx
        .update(reservations)
        .set({ depositStatus: 'VOIDED', updatedAt: now })
        .where(and(eq(reservations.id, d.reservationId), eq(reservations.depositStatus, 'CARD_SAVED')));
    });
  }

  const waiting = await db
    .select({ reservation: reservations, payment: reservationPayments, branch: branches })
    .from(reservationPayments)
    .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(and(eq(reservationPayments.status, 'CARD_SAVED'), eq(reservations.status, 'CONFIRMED')));

  let held = 0;
  let failed = 0;
  let outage: unknown;
  for (const row of waiting) {
    const { reservation: r, payment: p } = row;
    if (savedCardHoldAt(r.reservedDate).getTime() > now.getTime()) continue;
    if (!p.savedCustomerId || !p.savedPaymentMethodId) continue;
    const amountUsd = Number(p.authorizedAmount);

    let auth: Awaited<ReturnType<PaymentProviderPort['authorizeSavedCard']>>;
    try {
      auth = await payment.authorizeSavedCard({
        customerId: p.savedCustomerId,
        paymentMethodId: p.savedPaymentMethodId,
        amountUsd,
        referenceId: r.reservationCode,
        description: `Wangbijib ${row.branch.nameI18n.en} Deposit (${r.pax} guests)`,
        // Stable per saved card: a retry after a lost response replays the same hold instead of adding a second one.
        requestId: `savedhold:${p.id}`,
      });
    } catch (err) {
      // Only 402 is the card being refused (declined, or the bank wants the guest present). Anything else (outage, rate
      // limit, a key without permission, a request still in flight) is ours to fix: the next run tries again and the
      // batch alert fires, and no guest is told to pay again or cancelled for it.
      if (!(err instanceof ExternalProviderError && err.httpStatus === 402)) {
        // Still failing when free cancellation ends (D-2 00:00 KST): stop retrying and hand it to staff. The guest is
        // not mailed or cancelled for our error; the AUTH_FAILED reservation is kept out of the auto-cancel below.
        if (now.getTime() >= depositRetryDeadline(r.reservedDate).getTime()) {
          if (await stopSavedCardHold(db, notifications, r, row.branch, p.id, amountUsd, err, now)) failed += 1;
          continue;
        }
        outage ??= err;
        continue;
      }
      // The card refused, or wants the guest present: the reservation stays, the guest is asked to pay again.
      const updated = await db.transaction(async (tx) => {
        const [pay] = await tx
          .update(reservationPayments)
          .set({ status: 'FAILED', rawPayload: { error: err.message }, updatedAt: now })
          .where(and(eq(reservationPayments.id, p.id), eq(reservationPayments.status, 'CARD_SAVED')))
          .returning({ id: reservationPayments.id });
        if (!pay) return null;
        const [res] = await tx
          .update(reservations)
          .set({ depositStatus: 'AUTH_FAILED', updatedAt: now })
          .where(eq(reservations.id, r.id))
          .returning();
        await writeActivityLog(tx, {
          actorType: 'SYSTEM',
          action: 'PAYMENT_AUTHORIZE_FAILED',
          targetType: 'PAYMENT',
          targetId: p.id,
          targetSummary: `${r.reservationCode} / $${amountUsd.toFixed(2)} USD`,
          details: 'Hold on the saved card was refused; guest asked to pay again before free cancellation ends',
        });
        if (res) {
          await enqueueReservationEventNotifications(tx, notifications, {
            reservation: res,
            branch: row.branch,
            emailTemplate: 'DEPOSIT_AUTH_FAILED',
            telegramTitle: '예약금 가승인 실패',
            telegramTargets: ['BRANCH', 'HQ'],
            extraTelegramLine: '저장된 카드로 가승인하지 못했습니다. 고객에게 다시 결제해 달라는 메일을 보냈습니다. 방문 3일 전 23:59까지 재결제가 없으면 자동 취소됩니다.',
          });
        }
        return res ?? null;
      });
      if (updated) failed += 1;
      continue;
    }

    const confirmed = await db.transaction(async (tx) => {
      const [pay] = await tx
        .update(reservationPayments)
        .set({
          authorizationId: auth.authorizationId,
          status: 'AUTHORIZED',
          authorizedAt: now,
          expiresAt: auth.expiresAt ? new Date(auth.expiresAt) : null,
          ...(auth.card ? { cardBrand: auth.card.brand, cardLast4: auth.card.last4 } : {}),
          rawPayload: auth.raw ?? null,
          updatedAt: now,
        })
        .where(and(eq(reservationPayments.id, p.id), eq(reservationPayments.status, 'CARD_SAVED')))
        .returning({ id: reservationPayments.id });
      if (!pay) return false;
      const [res] = await tx
        .update(reservations)
        .set({ depositStatus: 'AUTHORIZED', updatedAt: now })
        .where(eq(reservations.id, r.id))
        .returning();
      if (res) {
        await enqueueReservationEventNotifications(tx, notifications, {
          reservation: res,
          branch: row.branch,
          emailTemplate: 'DEPOSIT_HOLD_PLACED',
          telegramTitle: '예약금 가승인',
          telegramTargets: ['BRANCH', 'HQ'],
        });
      }
      await writeActivityLog(tx, {
        actorType: 'SYSTEM',
        action: 'PAYMENT_AUTHORIZE',
        targetType: 'PAYMENT',
        targetId: p.id,
        targetSummary: `${r.reservationCode} / $${amountUsd.toFixed(2)} USD`,
        details: 'Hold placed on the saved card (3 days before the visit)',
      });
      return true;
    });
    if (confirmed) {
      held += 1;
    } else {
      // The saved card was dropped or replaced during the provider call: release the hold just made.
      await payment.voidAuthorization({ authorizationId: auth.authorizationId, requestId: `void:savedhold:${p.id}` });
    }
    notifications.outbox.eventBus.emit({
      type: 'PAYMENT_CHANGED',
      branchId: r.branchId,
      reservationId: r.id,
      occurredAt: now.toISOString(),
    });
  }

  // Hold refused (or a requested deposit, DEPOSIT_PENDING, never paid) and not paid by the end of the free-cancellation period: cancel,
  // free of charge.
  const unpaid = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        eq(reservations.status, 'CONFIRMED'),
        inArray(reservations.depositStatus, ['AUTH_FAILED', 'DEPOSIT_PENDING']),
        autoCancelsUnpaid(),
      ),
    );
  let cancelled = 0;
  for (const { reservation: r, branch } of unpaid) {
    if (owedDepositDeadline(r).getTime() > now.getTime()) continue;
    const legacy = r.depositStatus === 'DEPOSIT_PENDING';
    const done = await db.transaction(async (tx) => {
      const [res] = await tx
        .update(reservations)
        .set({ status: 'CANCELLED', cancelReason: legacy ? 'DEPOSIT_UNPAID' : 'DEPOSIT_AUTH_FAILED', cancelledAt: now, transferRequestedAt: null, version: r.version + 1, updatedAt: now })
        .where(and(eq(reservations.id, r.id), eq(reservations.status, 'CONFIRMED'), eq(reservations.depositStatus, r.depositStatus)))
        .returning();
      if (!res) return false;
      // A checkout the guest opened but never finished must not confirm a cancelled reservation.
      await tx
        .update(reservationPayments)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.status, 'CREATED')));
      await writeActivityLog(tx, {
        actorType: 'SYSTEM',
        action: 'RESERVATION_CANCEL',
        targetType: 'RESERVATION',
        targetId: r.id,
        targetSummary: `${r.reservationCode} / ${r.guestName} (${r.pax})`,
        changes: { status: { before: 'CONFIRMED', after: 'CANCELLED' } },
        details: legacy
          ? 'Requested deposit was not paid before free cancellation ended'
          : 'Deposit hold was refused and not paid again before free cancellation ended',
      });
      await enqueueReservationEventNotifications(tx, notifications, {
        reservation: res,
        branch,
        emailTemplate: 'BOOKING_CANCELLED',
        telegramTitle: '예약 취소',
        extraTelegramLine: legacy
          ? '예약금이 결제 기한까지 결제되지 않아 자동 취소했습니다.'
          : '예약금 가승인 실패 후 기한(방문 3일 전 23:59)까지 재결제가 없어 자동 취소했습니다.',
        penaltyRate: 0,
        penaltyAmountUsd: 0,
        releaseAmountUsd: 0,
      });
      return true;
    });
    if (!done) continue;
    cancelled += 1;
    notifications.outbox.eventBus.emit({ type: 'PAYMENT_CHANGED', branchId: r.branchId, reservationId: r.id, occurredAt: now.toISOString() });
  }

  // A saved card is kept only while it can still be needed: until its hold is settled (released, charged, refused,
  // or never placed). Then it is deleted at the provider and only the masked card stays here.
  // shortcut: a card whose hold is still open stays until that hold is settled (visit +2 days at most); delete right
  // after the hold once it is verified that an open hold survives the deletion.
  const spent = await db
    .select({ id: reservationPayments.id, customerId: reservationPayments.savedCustomerId })
    .from(reservationPayments)
    .where(and(isNotNull(reservationPayments.savedCustomerId), notInArray(reservationPayments.status, ['CARD_SAVED', 'AUTHORIZED', 'VOID_PENDING'])));
  for (const s of spent) {
    try {
      await payment.deleteSavedCard({ customerId: s.customerId! });
      await db
        .update(reservationPayments)
        .set({ savedCustomerId: null, savedPaymentMethodId: null, updatedAt: now })
        .where(eq(reservationPayments.id, s.id));
    } catch (err) {
      outage ??= err;
    }
  }

  if (held > 0 || failed > 0 || cancelled > 0) triggerOutboxImmediate(notifications.outbox);
  if (outage) throw outage;
  return { held, failed, dropped: droppedIds.length, cancelled };
}

async function stopSavedCardHold(
  db: Db,
  notifications: NotificationRuntimeConfig,
  r: typeof reservations.$inferSelect,
  branch: typeof branches.$inferSelect,
  paymentId: string,
  amountUsd: number,
  err: unknown,
  now: Date,
): Promise<boolean> {
  const reason = providerErrorText(err);
  const stopped = await db.transaction(async (tx) => {
    const [pay] = await tx
      .update(reservationPayments)
      .set({ status: 'FAILED', rawPayload: { error: reason, holdRetryStopped: true }, updatedAt: now })
      .where(and(eq(reservationPayments.id, paymentId), eq(reservationPayments.status, 'CARD_SAVED')))
      .returning({ id: reservationPayments.id });
    if (!pay) return false;
    const [res] = await tx
      .update(reservations)
      .set({ depositStatus: 'AUTH_FAILED', updatedAt: now })
      .where(eq(reservations.id, r.id))
      .returning();
    await writeActivityLog(tx, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_AUTHORIZE_FAILED',
      targetType: 'PAYMENT',
      targetId: paymentId,
      targetSummary: `${r.reservationCode} / $${amountUsd.toFixed(2)} USD`,
      details: 'Hold on the saved card kept failing with a provider error until free cancellation ended; retries stopped, staff to contact the guest',
    });
    // Same branch + 통합 예약알림 message as a refused hold, without the guest mail: staff call the guest.
    if (res) {
      await enqueueReservationEventNotifications(tx, notifications, {
        reservation: res,
        branch,
        telegramTitle: '예약금 가승인 실패',
        telegramTargets: ['BRANCH', 'HQ'],
        telegramEventType: 'SAVED_CARD_HOLD_STOPPED',
        extraTelegramLine: '결제사 오류로 가승인을 하지 못했습니다. 자동 취소되지 않으니 고객에게 연락해 주세요.',
      });
    }
    return true;
  });
  if (!stopped) return false;
  notifications.outbox.eventBus.emit({ type: 'PAYMENT_CHANGED', branchId: r.branchId, reservationId: r.id, occurredAt: now.toISOString() });
  return true;
}
