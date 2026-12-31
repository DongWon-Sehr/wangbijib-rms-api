import { and, desc, eq, gt, inArray, isNull, sql, TransactionRollbackError } from 'drizzle-orm';
import { isStripeHoldExpired, verifyStripeSignature } from '../../adapters/stripe/stripe.adapter.js';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  isStaffVisibleStatus,
  outboxJobs,
  reservationPayments,
  reservations,
} from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../infra/http/errors.js';
import { issueManageToken, parseManageToken, verifyManageToken } from '../../infra/http/manage-token.js';
import { PAYMENT_TTL_MINUTES } from '../../config/constants.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { AuthorizationNotHeldError, type PaymentProviderPort } from '../../ports/payment.port.js';
import { acquireAdvisoryLocks, slotLockKey } from '../../infra/lock/advisory-lock.js';
import { assertSlotBookable } from '../reservations/policy.js';
import { savedCardHoldAt, STAFF_PAX_REQUEST } from './policy.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import { loadSingleSlotBookabilityData } from '../reservations/repo.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import {
  enqueueOutboxJob,
  sendDevAlertTelegram,
  sendSystemAlertTelegram,
  triggerOutboxImmediate,
  type OutboxDeps,
} from '../notifications/outbox.js';
import {
  enqueueCaptureDeclinedNotifications,
  enqueueReservationEventNotifications,
  processWebhookEventOnce,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import {
  assertNoDepositJobInProgress,
  enqueueDepositCapture,
  enqueueDepositVoid,
  findActiveAuthorizedPayment,
  runDepositOutbox,
} from './deposit-actions.js';
import { expirePendingPaymentsJob } from './jobs.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';

// 409 for a new request against a deposit that is already settled (payment-and-deposit-policy.md 6.2).
function assertDepositNotSettled(depositStatus: string, alreadyProcessed: string[]): void {
  if (alreadyProcessed.includes(depositStatus)) {
    throw new ConflictError('CONFLICT', `Deposit is already ${depositStatus}.`, {
      reason: 'ALREADY_PROCESSED',
    });
  }
  if (['CAPTURED', 'VOIDED', 'EXPIRED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'CAPTURE_DECLINED', 'TRANSFERRED'].includes(depositStatus)) {
    throw new ConflictError('CONFLICT', `Deposit is ${depositStatus}.`, {
      reason: 'INVALID_DEPOSIT_STATE',
    });
  }
}

export interface PaymentServiceDeps {
  db: Db;
  clock: ClockPort;
  payment: PaymentProviderPort;
  notifications: NotificationRuntimeConfig;
  manageTokenSecret: string;
  paypalWebhookId?: string;
  stripeWebhookSecret?: string;
}

// 4.4 POST /public/reservations/:code/paypal/authorize
export async function authorizePublicReservation(
  deps: PaymentServiceDeps,
  input: { reservationCode: string; orderId: string },
) {
  const now = deps.clock.now();
  const [row] = await deps.db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.reservationCode, input.reservationCode))
    .limit(1);

  if (!row) throw new NotFoundError('Reservation not found.');

  const [payRow] = await deps.db
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, row.reservation.id),
        eq(reservationPayments.orderId, input.orderId),
      ),
    )
    .limit(1);

  if (!payRow) throw new NotFoundError('Payment order not found for this reservation.');

  // Idempotent if already confirmed/authorized
  const confirmedWith = (resv: typeof row.reservation, pay: typeof payRow) => {
    if (resv.status !== 'CONFIRMED' || (pay.status !== 'AUTHORIZED' && pay.status !== 'CARD_SAVED')) return null;
    const held = pay.status === 'AUTHORIZED';
    return {
      reservationCode: resv.reservationCode,
      status: 'CONFIRMED' as const,
      depositStatus: pay.status,
      totalAuthorizedAmountUsd: held ? Number(pay.authorizedAmount) : 0,
      depositExpiresAt: pay.expiresAt ? pay.expiresAt.toISOString() : null,
      depositHoldAt: held ? null : savedCardHoldAt(resv.reservedDate).toISOString(),
      manageToken: issueManageToken(deps.manageTokenSecret, resv.id, resv.manageTokenVersion),
    };
  };
  const already = confirmedWith(row.reservation, payRow);
  if (already) return already;

  // Expiry guard runs BEFORE the provider authorize. PayPal: an approved-but-unauthorized AUTHORIZE order places no
  // card hold, so a late approval needs no void or mail. Stripe: the browser confirms the card with Stripe.js, so the
  // hold may already exist and is released here (releaseLateStripeHold). A late PAYMENT.AUTHORIZATION.CREATED
  // webhook still voids (handleLateAuthorizationWebhook) as the safety net.
  const isExpired =
    row.reservation.status === 'EXPIRED' ||
    row.reservation.status === 'CANCELLED' ||
    (row.reservation.pendingExpiresAt != null && row.reservation.pendingExpiresAt <= now);
  if (isExpired) {
    // Converge the rows now instead of waiting for the 1-minute batch.
    await expirePendingPaymentsJob(deps.db, deps.clock, deps.notifications.outbox.eventBus);
    await deps.db
      .update(reservationPayments)
      .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
      .where(and(eq(reservationPayments.id, payRow.id), eq(reservationPayments.status, 'CREATED')));
    await writeActivityLog(deps.db, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_EXPIRE',
      targetType: 'PAYMENT',
      targetId: payRow.id,
      targetSummary: row.reservation.reservationCode,
      details: `Approval arrived after the ${PAYMENT_TTL_MINUTES}-minute payment window; PayPal authorize skipped (no hold)`,
    });
    await releaseLateStripeHold(deps, row.reservation, payRow, now);
    throw new ConflictError(
      'PAYMENT_TTL_EXPIRED',
      `Payment time (${PAYMENT_TTL_MINUTES} minutes) ran out. Nothing was charged. Please book again.`,
    );
  }

  // A resumed hold whose amount changed replaced this order (reservation-api.md 4.3.1); only the latest may authorize.
  if (payRow.status !== 'CREATED') {
    throw new ConflictError(
      'PAYMENT_ORDER_SUPERSEDED',
      'This payment order was replaced by a newer checkout. Please use the latest one.',
    );
  }

  const authRes = await deps.payment
    .authorizeOrder({ orderId: input.orderId, requestId: `auth:${payRow.id}` })
    .catch(async (err: unknown) => {
      if (err instanceof AuthorizationNotHeldError) await alertAuthorizationNotHeld(deps, row.reservation, err);
      // The provider refused (no card on the order, declined, ...): a guest-facing 422, not a 500.
      if (err instanceof ExternalProviderError && err.permanent) {
        throw new DomainError(422, 'PAYMENT_AUTHORIZATION_FAILED', 'The payment provider did not authorize this order.');
      }
      throw err;
    });

  // Stripe, booked before the hold window: the card is saved and nothing is held yet (policy 3.6).
  const saved = authRes.authorizationId ? null : (authRes.savedCard ?? null);
  const settled = saved ? ('CARD_SAVED' as const) : ('AUTHORIZED' as const);

  // Verify amount & currency match server-computed deposit
  const expectedAmount = Number(payRow.authorizedAmount);
  if (!saved && (authRes.currency !== 'USD' || Math.abs(authRes.amountUsd - expectedAmount) > 0.01)) {
    await enqueueOutboxJob(deps.db, {
      jobType: 'PAYMENT_VOID',
      reservationId: row.reservation.id,
      paymentId: payRow.id,
      requestKey: `void:mismatch:${payRow.id}`,
      payload: {
        paymentId: payRow.id,
        authorizationId: authRes.authorizationId,
        branchId: row.reservation.branchId,
        keepReservationStatus: true,
      },
    });
    triggerOutboxImmediate(deps.notifications.outbox);
    throw new DomainError(422, 'PAYMENT_AUTHORIZATION_FAILED', 'Authorized amount/currency mismatch.');
  }

  const expiresAt = saved
    ? null
    : authRes.expiresAt
      ? new Date(authRes.expiresAt)
      : new Date(now.getTime() + 29 * 86_400_000);

  // Conditional confirm: release, TTL expiry or an order replacement may have landed during the PayPal call.
  const updated = await deps.db.transaction(async (tx) => {
    const [confirmedPay] = await tx
      .update(reservationPayments)
      .set({
        authorizationId: saved ? null : authRes.authorizationId,
        savedCustomerId: authRes.savedCard?.customerId ?? null,
        savedPaymentMethodId: authRes.savedCard?.paymentMethodId ?? null,
        cardBrand: authRes.card?.brand ?? null,
        cardLast4: authRes.card?.last4 ?? null,
        status: settled,
        authorizedAt: saved ? null : now,
        expiresAt,
        pendingExpiresAt: null,
        rawPayload: authRes.raw ?? null,
        updatedAt: now,
      })
      .where(and(eq(reservationPayments.id, payRow.id), eq(reservationPayments.status, 'CREATED')))
      .returning({ id: reservationPayments.id });

    const [updatedRes] = confirmedPay
      ? await tx
          .update(reservations)
          .set({
            status: 'CONFIRMED',
            depositStatus: settled,
            depositAmount: expectedAmount.toFixed(2),
            pendingExpiresAt: null,
            version: sql`${reservations.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(reservations.id, row.reservation.id),
              eq(reservations.status, 'PENDING_PAYMENT'),
              gt(reservations.pendingExpiresAt, deps.clock.now()),
            ),
          )
          .returning()
      : [];
    if (!updatedRes) {
      tx.rollback();
      return null;
    }

    await writeActivityLog(tx, {
      actorType: 'GUEST',
      actorEmail: row.reservation.guestEmail,
      actorName: row.reservation.guestName,
      action: 'RESERVATION_CREATE',
      targetType: 'RESERVATION',
      targetId: row.reservation.id,
      targetSummary: `${row.reservation.reservationCode} / ${row.reservation.guestName} (${row.reservation.pax})`,
      details: saved
        ? `Card saved; $${expectedAmount.toFixed(2)} USD will be held 3 days before the visit`
        : `PayPal authorized $${expectedAmount.toFixed(2)} USD`,
    });
    if (!saved) {
      await writeActivityLog(tx, {
        actorType: 'GUEST',
        actorEmail: row.reservation.guestEmail,
        actorName: row.reservation.guestName,
        action: 'PAYMENT_AUTHORIZE',
        targetType: 'PAYMENT',
        targetId: payRow.id,
        targetSummary: `${row.reservation.reservationCode} / $${expectedAmount.toFixed(2)} USD`,
      });
    }

    await enqueueReservationEventNotifications(tx, deps.notifications, {
      reservation: updatedRes!,
      branch: row.branch,
      emailTemplate: 'BOOKING_CONFIRMED',
      telegramTitle: '신규 예약',
    });

    return updatedRes;
  }).catch((err) => {
    if (err instanceof TransactionRollbackError) return null;
    throw err;
  });

  if (!updated) {
    // The same order confirmed by a concurrent call (the browser and the provider's webhook arrive together): that
    // is success, and its hold must not be released as if it were a late one.
    const [raced] = await deps.db
      .select({ reservation: reservations, payment: reservationPayments })
      .from(reservationPayments)
      .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
      .where(eq(reservationPayments.id, payRow.id))
      .limit(1);
    const done = raced && confirmedWith(raced.reservation, raced.payment);
    if (done) return done;
  }
  if (!updated && saved) {
    // Nothing was held, so there is nothing to release.
    throw new ConflictError('PAYMENT_TTL_EXPIRED', 'The payment window closed before confirmation. Nothing was charged. Please book again.');
  }
  if (!updated) {
    // The hold ended while PayPal authorized: release the new card hold like a late authorization (3.2).
    await deps.db.transaction(async (tx) => {
      await tx
        .update(reservationPayments)
        .set({
          authorizationId: authRes.authorizationId,
          status: 'VOID_PENDING',
          pendingExpiresAt: null,
          rawPayload: authRes.raw ?? null,
          updatedAt: now,
        })
        .where(eq(reservationPayments.id, payRow.id));
      await enqueueDepositVoid(tx, {
        reservationId: row.reservation.id,
        branchId: row.reservation.branchId,
        payment: { id: payRow.id, authorizationId: authRes.authorizationId },
        keepReservationStatus: true,
        notify: 'PAYMENT_EXPIRED_VOIDED',
        now,
      });
      await writeActivityLog(tx, {
        actorType: 'SYSTEM',
        action: 'PAYMENT_LATE_AUTH_VOIDED',
        targetType: 'PAYMENT',
        targetId: payRow.id,
        targetSummary: row.reservation.reservationCode,
        details: 'Hold released or expired while PayPal authorize was in flight',
      });
    });
    triggerOutboxImmediate(deps.notifications.outbox);
    throw new ConflictError(
      'PAYMENT_TTL_EXPIRED',
      'The payment window closed before confirmation. The card hold is being released; nothing was charged. Please book again.',
    );
  }

  triggerOutboxImmediate(deps.notifications.outbox);

  deps.notifications.outbox.eventBus.emit({
    type: 'RESERVATION_CHANGED',
    branchId: updated.branchId,
    reservationId: updated.id,
    changeType: 'CREATED',
    occurredAt: now.toISOString(),
  });

  return {
    reservationCode: updated.reservationCode,
    status: 'CONFIRMED' as const,
    depositStatus: settled,
    totalAuthorizedAmountUsd: saved ? 0 : expectedAmount,
    depositExpiresAt: expiresAt ? expiresAt.toISOString() : null,
    depositHoldAt: saved ? savedCardHoldAt(updated.reservedDate).toISOString() : null,
    manageToken: issueManageToken(deps.manageTokenSecret, updated.id, updated.manageTokenVersion),
  };
}

// 4.7 POST /public/manage/:token/paypal/authorize-additional

// A guest checkout for staff's party-size request that failed does not end the request: it is reopened (no order) until its
// own deadline, so the mail link and manage page can pay it again (payment-and-deposit-policy.md 3.4.1). Only staff, a paid
// checkout or the deadline end it. Call after the failed row left CREATED (one open INCREMENTAL row per reservation).
async function reopenStaffPaxRequest(tx: Pick<Db, 'insert'>, failed: typeof reservationPayments.$inferSelect, now: Date): Promise<void> {
  if ((failed.rawPayload as { requestedBy?: unknown } | null)?.requestedBy !== STAFF_PAX_REQUEST) return;
  if (!failed.pendingExpiresAt || failed.pendingExpiresAt <= now) return;
  await tx.insert(reservationPayments).values({
    reservationId: failed.reservationId,
    paymentKind: 'INCREMENTAL',
    authorizedAmount: failed.authorizedAmount,
    currency: failed.currency,
    status: 'CREATED',
    pendingChangesJson: failed.pendingChangesJson,
    baseVersion: failed.baseVersion,
    pendingExpiresAt: failed.pendingExpiresAt,
    rawPayload: { requestedBy: STAFF_PAX_REQUEST },
  });
}

export async function authorizeAdditionalPublicReservation(
  deps: PaymentServiceDeps,
  input: { token: string; orderId: string },
) {
  const parsed = parseManageToken(input.token);
  if (!parsed) throw new NotFoundError('Invalid manage token.', 'INVALID_MANAGE_TOKEN');

  const [row] = await deps.db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, parsed.reservationId))
    .limit(1);

  if (
    !row ||
    !verifyManageToken(
      deps.manageTokenSecret,
      input.token,
      row.reservation.id,
      row.reservation.manageTokenVersion,
    )
  ) {
    throw new NotFoundError('Invalid manage token.', 'INVALID_MANAGE_TOKEN');
  }

  const [incPay] = await deps.db
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, row.reservation.id),
        eq(reservationPayments.orderId, input.orderId),
        eq(reservationPayments.paymentKind, 'INCREMENTAL'),
      ),
    )
    .limit(1);

  if (!incPay) throw new NotFoundError('Incremental payment order not found.');

  const confirmedResult = (r: typeof reservations.$inferSelect, pay: { authorizedAmount: string; expiresAt: Date | null }) => ({
    reservationCode: r.reservationCode,
    status: r.status,
    reservedDate: r.reservedDate,
    slotTime: r.slotTime.slice(0, 5),
    pax: r.pax,
    depositStatus: r.depositStatus,
    totalAuthorizedAmountUsd: r.depositStatus === 'CARD_SAVED' ? 0 : Number(pay.authorizedAmount),
    depositExpiresAt: pay.expiresAt ? pay.expiresAt.toISOString() : null,
    depositHoldAt: r.depositStatus === 'CARD_SAVED' ? savedCardHoldAt(r.reservedDate).toISOString() : null,
  });

  if (incPay.status === 'AUTHORIZED' || incPay.status === 'CARD_SAVED') return confirmedResult(row.reservation, incPay);

  const now = deps.clock.now();
  const r = row.reservation;
  const baseVersion = incPay.baseVersion ?? r.version;
  if (incPay.status !== 'CREATED' || baseVersion !== r.version || r.status !== 'CONFIRMED') {
    throw new ConflictError('VERSION_CONFLICT', 'Reservation was modified while payment was pending.');
  }

  // Same as the initial path: no PayPal authorize after the window, so no replacement hold exists (a Stripe one is released).
  if (incPay.pendingExpiresAt != null && incPay.pendingExpiresAt <= now) {
    await deps.db
      .update(reservationPayments)
      .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
      .where(and(eq(reservationPayments.id, incPay.id), eq(reservationPayments.status, 'CREATED')));
    await releaseLateStripeHold(deps, r, incPay, now);
    throw new ConflictError('PAYMENT_TTL_EXPIRED', 'Re-authorization checkout window expired.');
  }
  let authRes: Awaited<ReturnType<PaymentProviderPort['authorizeOrder']>>;
  try {
    authRes = await deps.payment.authorizeOrder({
      orderId: input.orderId,
      requestId: `auth:${incPay.id}`,
    });
  } catch (err) {
    // A transient error (timeout, 5xx, 429) may have authorized at the provider anyway: the order stays CREATED, so the
    // guest's retry replays it (same request id) and, if nobody retries, the TTL job expires it and a late
    // PAYMENT.AUTHORIZATION.CREATED webhook voids the hold. Marking it FAILED here would hide such a hold.
    if (!(err instanceof ExternalProviderError && err.permanent)) throw err;
    if (err instanceof AuthorizationNotHeldError) await alertAuthorizationNotHeld(deps, r, err);
    // policy 3.4: only the replacement order fails; the existing reservation and hold are untouched.
    await deps.db.transaction(async (tx) => {
      await tx
        .update(reservationPayments)
        .set({ status: 'FAILED', updatedAt: now })
        .where(eq(reservationPayments.id, incPay.id));
      await reopenStaffPaxRequest(tx, incPay, now);
    });
    throw new DomainError(422, 'PAYMENT_AUTHORIZATION_FAILED', 'PayPal authorization failed.');
  }

  // Release the just-approved replacement hold and keep the original reservation/hold intact.
  const voidNewAuthorization = async () => {
    await deps.db.transaction(async (tx) => {
      await tx
        .update(reservationPayments)
        .set({
          authorizationId: authRes.authorizationId,
          status: 'VOID_PENDING',
          rawPayload: authRes.raw ?? null,
          updatedAt: now,
        })
        .where(eq(reservationPayments.id, incPay.id));
      await reopenStaffPaxRequest(tx, incPay, now);
      await enqueueOutboxJob(tx, {
        jobType: 'PAYMENT_VOID',
        reservationId: r.id,
        paymentId: incPay.id,
        requestKey: `void:${incPay.id}`,
        nextAttemptAt: now,
        payload: {
          paymentId: incPay.id,
          authorizationId: authRes.authorizationId,
          branchId: r.branchId,
          keepReservationStatus: true,
        },
      });
    });
    triggerOutboxImmediate(deps.notifications.outbox);
  };

  // Stripe, new date before the hold window: the replacement only saves the card (policy 3.6).
  const saved = authRes.authorizationId ? null : (authRes.savedCard ?? null);
  const settled = saved ? ('CARD_SAVED' as const) : ('AUTHORIZED' as const);

  const expectedAmount = Number(incPay.authorizedAmount);
  if (!saved && (authRes.currency !== 'USD' || Math.abs(authRes.amountUsd - expectedAmount) > 0.01)) {
    await voidNewAuthorization();
    throw new DomainError(422, 'PAYMENT_AUTHORIZATION_FAILED', 'Authorized amount/currency mismatch.');
  }

  const expiresAt = saved
    ? null
    : authRes.expiresAt
      ? new Date(authRes.expiresAt)
      : new Date(now.getTime() + 29 * 86_400_000);
  const changes = (incPay.pendingChangesJson ?? {}) as {
    pax?: number;
    reservedDate?: string;
    slotTime?: string;
    notes?: string | null;
  };
  const b = row.branch;
  const policy = await getBookingPolicy(deps.db);
  const nextDate = changes.reservedDate ?? r.reservedDate;
  const nextSlotSec = changes.slotTime ? `${changes.slotTime}:00` : r.slotTime;
  const nextPax = changes.pax ?? r.pax;

  let updated: typeof reservations.$inferSelect;
  try {
    if (now.getTime() > r.reservedAt.getTime() - policy.modifyCutoffMinutes * 60_000) {
      throw new ConflictError(
        'CUTOFF_EXCEEDED',
        `Modifications must be made at least ${policy.modifyCutoffMinutes} minutes before the visit time.`,
      );
    }
    updated = await deps.db.transaction(async (tx) => {
      if (nextDate !== r.reservedDate || nextSlotSec !== r.slotTime) {
        await acquireAdvisoryLocks(tx, [
          slotLockKey(b.id, r.reservedDate, r.slotTime),
          slotLockKey(b.id, nextDate, nextSlotSec),
        ]);
        const slotData = await loadSingleSlotBookabilityData(tx, b.id, nextDate, nextSlotSec, now);
        assertSlotBookable({
          now,
          branchSlug: b.slug,
          reservedDate: nextDate,
          slotTime: nextSlotSec,
          bookingCutoffHours: policy.bookingCutoffHours,
          ...slotData,
        });
      }

      const [updatedRes] = await tx
        .update(reservations)
        .set({
          pax: nextPax,
          reservedDate: nextDate,
          slotTime: nextSlotSec,
          ...(changes.notes !== undefined ? { notes: changes.notes } : {}),
          depositStatus: settled,
          depositAmount: expectedAmount.toFixed(2),
          // Paid: an unpaid deposit's deadline (DEPOSIT_PENDING) no longer applies.
          depositDueAt: null,
          version: r.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(reservations.id, r.id),
            eq(reservations.version, baseVersion),
            eq(reservations.status, 'CONFIRMED'),
          ),
        )
        .returning();
      if (!updatedRes) {
        throw new ConflictError('VERSION_CONFLICT', 'Reservation was modified while payment was pending.');
      }

      // Single active authorization: the previous hold moves to VOID_PENDING before the new one becomes AUTHORIZED.
      const [oldActive] = await tx
        .update(reservationPayments)
        .set({ status: 'VOID_PENDING', updatedAt: now })
        .where(
          and(
            eq(reservationPayments.reservationId, r.id),
            eq(reservationPayments.status, 'AUTHORIZED'),
          ),
        )
        .returning();
      if (oldActive?.authorizationId) {
        await enqueueOutboxJob(tx, {
          jobType: 'PAYMENT_VOID',
          reservationId: r.id,
          paymentId: oldActive.id,
          requestKey: `void:${oldActive.id}`,
          nextAttemptAt: now,
          payload: {
            paymentId: oldActive.id,
            authorizationId: oldActive.authorizationId,
            branchId: r.branchId,
            keepReservationStatus: true,
          },
        });
      }

      // A saved card that was waiting for its hold is replaced too (nothing to release at the provider).
      await tx
        .update(reservationPayments)
        .set({ status: 'VOIDED', voidedAt: now, updatedAt: now })
        .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.status, 'CARD_SAVED')));

      // The TTL job may have expired the replacement order during the PayPal call: roll back, void the new hold.
      const [confirmedInc] = await tx
        .update(reservationPayments)
        .set({
          authorizationId: saved ? null : authRes.authorizationId,
          savedCustomerId: authRes.savedCard?.customerId ?? null,
          savedPaymentMethodId: authRes.savedCard?.paymentMethodId ?? null,
        cardBrand: authRes.card?.brand ?? null,
        cardLast4: authRes.card?.last4 ?? null,
          status: settled,
          authorizedAt: saved ? null : now,
          expiresAt,
          pendingExpiresAt: null,
          rawPayload: authRes.raw ?? null,
          updatedAt: now,
        })
        .where(and(eq(reservationPayments.id, incPay.id), eq(reservationPayments.status, 'CREATED')))
        .returning({ id: reservationPayments.id });
      if (!confirmedInc) {
        throw new ConflictError('PAYMENT_TTL_EXPIRED', 'Re-authorization checkout window expired.');
      }

      await writeActivityLog(tx, {
        actorType: 'GUEST',
        actorEmail: r.guestEmail,
        actorName: r.guestName,
        action: 'RESERVATION_UPDATE',
        targetType: 'RESERVATION',
        targetId: r.id,
        targetSummary: `${r.reservationCode} / ${r.guestName} (${nextPax})`,
        changes: {
          ...(nextDate !== r.reservedDate ? { reservedDate: { before: r.reservedDate, after: nextDate } } : {}),
          ...(nextSlotSec !== r.slotTime
            ? { slotTime: { before: r.slotTime.slice(0, 5), after: nextSlotSec.slice(0, 5) } }
            : {}),
          ...(nextPax !== r.pax ? { pax: { before: r.pax, after: nextPax } } : {}),
          deposit: {
            before: oldActive ? Number(oldActive.authorizedAmount) : 0,
            after: expectedAmount,
          },
        },
        details: saved
          ? `Guest self-service modification; card saved again, $${expectedAmount.toFixed(2)} USD will be held 3 days before the visit`
          : `Guest self-service modification with PayPal re-authorization $${expectedAmount.toFixed(2)} USD`,
      });

      await enqueueReservationEventNotifications(tx, deps.notifications, {
        reservation: updatedRes,
        branch: b,
        emailTemplate: 'BOOKING_MODIFIED',
        telegramTitle: '예약 변경',
        previous: r,
      });

      return updatedRes;
    });
  } catch (err) {
    // A saved card holds nothing; its order row is left for the TTL job.
    if (!saved) await voidNewAuthorization();
    throw err;
  }
  triggerOutboxImmediate(deps.notifications.outbox);

  deps.notifications.outbox.eventBus.emit({
    type: 'RESERVATION_CHANGED',
    branchId: updated.branchId,
    reservationId: updated.id,
    changeType: 'UPDATED',
    occurredAt: now.toISOString(),
  });

  return confirmedResult(updated, { authorizedAmount: incPay.authorizedAmount, expiresAt });
}

// Stripe only: the hold is placed by the browser (Stripe.js) before this call, so an approval after the payment
// window may already hold the card. Release it now instead of waiting for the webhook (which still does it if this
// lookup fails). The conditional update keeps this and the webhook from both enqueueing a void.
async function releaseLateStripeHold(
  deps: PaymentServiceDeps,
  reservation: typeof reservations.$inferSelect,
  payRow: typeof reservationPayments.$inferSelect,
  now: Date,
): Promise<void> {
  const orderId = payRow.orderId;
  if (payRow.provider !== 'stripe' || !orderId || orderId.startsWith('seti_') || payRow.authorizationId) return;
  const held = await deps.payment
    .getAuthorization({ authorizationId: orderId })
    .then((a) => a.status === 'CREATED')
    .catch(() => false);
  if (!held) return;
  const voided = await deps.db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(reservationPayments)
      .set({ authorizationId: orderId, status: 'VOID_PENDING', pendingExpiresAt: null, updatedAt: now })
      .where(
        and(
          eq(reservationPayments.id, payRow.id),
          inArray(reservationPayments.status, ['CREATED', 'EXPIRED']),
          isNull(reservationPayments.authorizationId),
        ),
      )
      .returning({ id: reservationPayments.id });
    if (!claimed) return false;
    await enqueueDepositVoid(tx, {
      reservationId: reservation.id,
      branchId: reservation.branchId,
      payment: { id: payRow.id, authorizationId: orderId },
      keepReservationStatus: true,
      ...(payRow.paymentKind === 'INITIAL' ? { notify: 'PAYMENT_EXPIRED_VOIDED' as const } : {}),
      now,
    });
    await writeActivityLog(tx, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_LATE_AUTH_VOIDED',
      targetType: 'PAYMENT',
      targetId: payRow.id,
      targetSummary: reservation.reservationCode,
      details: 'Stripe hold confirmed after the payment window; released',
    });
    return true;
  });
  if (voided) triggerOutboxImmediate(deps.notifications.outbox);
}

// PayPal answered the authorize with a status other than CREATED (e.g. PENDING review): the reservation is not
// confirmed and staff should know, since a PENDING one may still turn into a hold (then voided as a late one).
async function alertAuthorizationNotHeld(
  deps: PaymentServiceDeps,
  reservation: typeof reservations.$inferSelect,
  err: AuthorizationNotHeldError,
): Promise<void> {
  await sendSystemAlertTelegram(
    deps.notifications.outbox,
    'PAYMENT_AUTH_NOT_HELD',
    `[예약] 예약금 - 가승인 미확정 (${err.status})\n예약번호: ${reservation.reservationCode}\nAuthorization ID: ${err.authorizationId}\n예약은 확정되지 않았습니다. 나중에 승인되면 자동으로 취소(void)됩니다.`,
    undefined,
    reservation.id,
  );
}

// 6.7 POST /admin/reservations/:id/deposit/void: any staff-visible status (CONFIRMED visit, or CANCELLED / NO_SHOW
// whose void or capture job went DEAD), as long as the hold is still AUTHORIZED.
export async function adminVoidDeposit(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  reason: string | undefined,
  outboxDeps: OutboxDeps,
) {
  const row = await loadStaffReservation(db, principal, reservationId);

  const activePay = await findActiveAuthorizedPayment(db, reservationId);
  if (!activePay || !activePay.authorizationId) {
    assertDepositNotSettled(row.depositStatus, ['VOIDED']);
    throw new ValidationError('No active authorized deposit found for this reservation.');
  }
  await assertNoDepositJobInProgress(db, activePay.id);

  await enqueueDepositVoid(db, {
    reservationId,
    branchId: row.branchId,
    payment: activePay,
    notify: 'DEPOSIT_VOIDED',
    now: outboxDeps.clock.now(),
    reviveDead: true,
  });

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'PAYMENT_VOID',
    targetType: 'PAYMENT',
    targetId: activePay.id,
    targetSummary: `${row.reservationCode} / $${activePay.authorizedAmount} USD`,
    details: reason ?? 'Manual admin void',
  });

  return {
    reservationId,
    paymentId: activePay.id,
    depositProcessing: await runDepositOutbox(outboxDeps, activePay.id, ['VOIDED']),
  };
}

// 6.8 POST /admin/reservations/:id/deposit/capture: the no-show 100% capture again, for a NO_SHOW reservation whose
// capture job went DEAD and still holds the deposit (marking NO_SHOW is the only other way to capture).
export async function adminCaptureNoShowDeposit(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  reason: string | undefined,
  outboxDeps: OutboxDeps,
) {
  const row = await loadStaffReservation(db, principal, reservationId);
  if (row.status !== 'NO_SHOW') {
    throw new ConflictError('CONFLICT', 'Only a NO_SHOW reservation can be captured here.', { reason: 'INVALID_STATUS' });
  }
  const activePay = await findActiveAuthorizedPayment(db, reservationId);
  if (!activePay || !activePay.authorizationId) {
    assertDepositNotSettled(row.depositStatus, ['CAPTURED']);
    throw new ValidationError('No active authorized deposit found for this reservation.');
  }
  await assertNoDepositJobInProgress(db, activePay.id);

  const { amountUsd } = await enqueueDepositCapture(db, {
    reservationId,
    branchId: row.branchId,
    payment: activePay,
    penaltyRate: 100,
    captureReason: 'NO_SHOW',
    now: outboxDeps.clock.now(),
    reviveDead: true,
  });

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'PAYMENT_CAPTURE',
    targetType: 'PAYMENT',
    targetId: activePay.id,
    targetSummary: `${row.reservationCode} / $${amountUsd.toFixed(2)} of $${activePay.authorizedAmount} USD (CAPTURE_100)`,
    changes: { depositAction: 'CAPTURE_100', penaltyRate: 100, captureReason: 'NO_SHOW' },
    details: reason ?? 'No-show capture again',
  });

  return {
    reservationId,
    paymentId: activePay.id,
    captureAmountUsd: amountUsd,
    depositProcessing: await runDepositOutbox(outboxDeps, activePay.id, ['CAPTURED']),
  };
}

async function loadStaffReservation(db: Db, principal: AdminPrincipal, reservationId: string) {
  const [row] = await db.select().from(reservations).where(eq(reservations.id, reservationId)).limit(1);
  if (!row || !isStaffVisibleStatus(row.status)) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.branchId);
  return row;
}

// 6.9 POST /admin/reservations/:id/deposit/refund
export async function adminRefundDeposit(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  input: { refundRate: 50 | 100; reason: string },
  outboxDeps: OutboxDeps,
) {
  const [row] = await db
    .select()
    .from(reservations)
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row || !isStaffVisibleStatus(row.status)) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.branchId);

  const [capturedPay] = await db
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, reservationId),
        eq(reservationPayments.status, 'CAPTURED'),
      ),
    )
    .orderBy(desc(reservationPayments.createdAt))
    .limit(1);

  if (capturedPay?.provider === 'legacy_squarespace') {
    throw new DomainError(409, 'LEGACY_REFUND_MANUAL', 'Legacy Squarespace deposits are refunded outside the system: use deposit/legacy-refunded.');
  }
  if (!capturedPay || !capturedPay.captureId || !capturedPay.capturedAmount) {
    assertDepositNotSettled(row.depositStatus, ['REFUNDED', 'PARTIALLY_REFUNDED']);
    throw new ValidationError('No captured deposit found to refund.');
  }
  await assertNoDepositJobInProgress(db, capturedPay.id);

  const capturedUsd = Number(capturedPay.capturedAmount);
  const amountUsd =
    input.refundRate === 100 ? capturedUsd : Number((capturedUsd * 0.5).toFixed(2));

  await enqueueOutboxJob(db, {
    jobType: 'PAYMENT_REFUND',
    reservationId,
    paymentId: capturedPay.id,
    requestKey: `refund:${capturedPay.id}`,
    nextAttemptAt: outboxDeps.clock.now(),
    reviveDead: true,
    payload: {
      paymentId: capturedPay.id,
      captureId: capturedPay.captureId,
      amountUsd,
      isFull: input.refundRate === 100,
      reason: input.reason,
      branchId: row.branchId,
    },
  });

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'PAYMENT_REFUND',
    targetType: 'PAYMENT',
    targetId: capturedPay.id,
    targetSummary: `${row.reservationCode} / $${amountUsd.toFixed(2)} USD (${input.refundRate}%)`,
    details: input.reason,
  });

  return {
    reservationId,
    paymentId: capturedPay.id,
    refundAmountUsd: amountUsd,
    depositProcessing: await runDepositOutbox(outboxDeps, capturedPay.id, [
      'REFUNDED',
      'PARTIALLY_REFUNDED',
    ]),
  };
}

// POST /admin/reservations/:id/deposit/legacy-refunded: staff refunded a legacy Squarespace deposit outside the system.
// Records it only: no PG call, no guest mail or telegram (staff sends the refund mail by hand).
export async function adminMarkLegacyRefunded(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  reason: string | undefined,
  now: Date,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(reservations).where(eq(reservations.id, reservationId)).limit(1).for('update');
    if (!row) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, row.branchId);
    const [pay] = await tx
      .select()
      .from(reservationPayments)
      .where(
        and(
          eq(reservationPayments.reservationId, reservationId),
          eq(reservationPayments.provider, 'legacy_squarespace'),
          eq(reservationPayments.status, 'CAPTURED'),
        ),
      )
      .limit(1);
    if (!pay || row.depositStatus !== 'CAPTURED') {
      throw new DomainError(409, 'LEGACY_REFUND_NOT_ALLOWED', 'No captured legacy Squarespace deposit to mark as refunded.', {
        depositStatus: row.depositStatus,
      });
    }
    const amount = pay.capturedAmount ?? pay.authorizedAmount;
    await tx
      .update(reservationPayments)
      .set({ status: 'REFUNDED', refundedAmount: amount, refundedAt: now, updatedAt: now })
      .where(eq(reservationPayments.id, pay.id));
    await tx.update(reservations).set({ depositStatus: 'REFUNDED', updatedAt: now }).where(eq(reservations.id, reservationId));
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'PAYMENT_LEGACY_REFUND',
      targetType: 'PAYMENT',
      targetId: pay.id,
      targetSummary: `${row.reservationCode} / $${amount} USD (legacy_squarespace)`,
      changes: { depositStatus: { before: 'CAPTURED', after: 'REFUNDED' }, refundedAmount: Number(amount) },
      details: reason ?? 'Legacy Squarespace deposit refunded outside the system',
    });
    return { reservationId, paymentId: pay.id, refundAmountUsd: Number(amount), depositProcessing: 'COMPLETED' as const };
  });
}

// POST /admin/reservations/:id/deposit/legacy-paid: an imported DEPOSIT_PENDING guest (private-note import marker) paid
// on the old Squarespace link instead. A staff-made DEPOSIT_PENDING reservation never had that link, so it is refused.
// Records it like an imported paid legacy deposit (CAPTURED, 환불 필요) so the reminder and auto-cancel stop; same
// as legacy-refunded: no PG call, no guest mail or telegram.
export async function adminMarkLegacyPaid(db: Db, principal: AdminPrincipal, reservationId: string, amountUsd: number, now: Date) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(reservations).where(eq(reservations.id, reservationId)).limit(1).for('update');
    if (!row) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, row.branchId);
    if (row.status !== 'CONFIRMED' || row.depositStatus !== 'DEPOSIT_PENDING' || !row.privateNotes?.includes(LEGACY_PRIVATE_NOTE_MARKER)) {
      throw new DomainError(409, 'LEGACY_PAID_NOT_ALLOWED', 'Only a confirmed imported reservation awaiting a legacy deposit can be marked as paid.', {
        status: row.status,
        depositStatus: row.depositStatus,
      });
    }
    // A checkout the guest opened on the new site (or a hold it placed) would take the deposit a second time.
    const [active] = await tx
      .select({ id: reservationPayments.id })
      .from(reservationPayments)
      .where(
        and(
          eq(reservationPayments.reservationId, reservationId),
          sql`(${reservationPayments.status} IN ('AUTHORIZED','CARD_SAVED') OR (${reservationPayments.status} = 'CREATED' AND (${reservationPayments.pendingExpiresAt} IS NULL OR ${reservationPayments.pendingExpiresAt} > ${now.toISOString()}::timestamptz)))`,
        ),
      )
      .limit(1);
    if (active) {
      throw new DomainError(409, 'LEGACY_PAID_CHECKOUT_ACTIVE', 'The guest has an open checkout or hold on the new site.', { paymentId: active.id });
    }
    const amount = amountUsd.toFixed(2);
    // Same fields as the importer's paid legacy row (migrate-legacy-lib.ts).
    const [pay] = await tx
      .insert(reservationPayments)
      .values({
        reservationId,
        provider: 'legacy_squarespace',
        paymentKind: 'INITIAL',
        status: 'CAPTURED',
        authorizedAmount: amount,
        capturedAmount: amount,
        capturedAt: now,
        penaltyRate: 0,
      })
      .returning({ id: reservationPayments.id });
    await tx
      .update(reservations)
      .set({ depositStatus: 'CAPTURED', depositAmount: amount, version: row.version + 1, updatedAt: now })
      .where(eq(reservations.id, reservationId));
    // Payment-link mail or reminder not sent yet: drop it (no CANCELLED status; DONE + reason, never sent).
    await tx
      .update(outboxJobs)
      .set({ status: 'DONE', lastError: 'Cancelled: legacy deposit paid on Squarespace', updatedAt: now })
      .where(
        and(
          eq(outboxJobs.reservationId, reservationId),
          eq(outboxJobs.status, 'PENDING'),
          sql`(${outboxJobs.requestKey} = ${`legacy-deposit-pending:${reservationId}`} OR ${outboxJobs.requestKey} LIKE ${`legacy-deposit-reminder:${reservationId}:%`})`,
        ),
      );
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'PAYMENT_LEGACY_PAID',
      targetType: 'PAYMENT',
      targetId: pay!.id,
      targetSummary: `${row.reservationCode} / $${amount} USD (legacy_squarespace)`,
      changes: { depositStatus: { before: 'DEPOSIT_PENDING', after: 'CAPTURED' }, capturedAmount: Number(amount) },
      details: 'Legacy deposit paid on the old Squarespace link',
    });
    return { reservationId, paymentId: pay!.id, capturedAmountUsd: Number(amount), depositStatus: 'CAPTURED' as const };
  });
}

type WebhookResource = Record<string, unknown>;

function relatedId(resource: WebhookResource, key: 'order_id' | 'authorization_id'): string | null {
  const related = (resource.supplementary_data as { related_ids?: Record<string, string> } | undefined)
    ?.related_ids;
  return related?.[key] ?? null;
}

function moneyValue(v: unknown): number | null {
  const value = (v as { value?: string } | undefined)?.value;
  return value != null ? Number(value) : null;
}

// PAYMENT.AUTHORIZATION.CREATED: a hold approved after its payment TTL (or for a dead reservation)
// is released right away; in-TTL holds are left to the authorize call (api 9.1).
async function handleLateAuthorizationWebhook(
  deps: PaymentServiceDeps,
  resource: WebhookResource,
  now: Date,
): Promise<boolean> {
  const authId = String(resource.id);
  const orderId = relatedId(resource, 'order_id');
  if (!orderId) return false;
  const [payRow] = await deps.db
    .select({ payment: reservationPayments, reservation: reservations })
    .from(reservationPayments)
    .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
    .where(eq(reservationPayments.orderId, orderId))
    .limit(1);
  if (!payRow || payRow.payment.authorizationId) return false;
  const { payment, reservation } = payRow;
  const ttlPassed = payment.pendingExpiresAt != null && payment.pendingExpiresAt <= now;
  // FAILED too: an order whose authorize call failed holds nothing we know of, so any hold that shows up is released.
  const late =
    payment.status === 'EXPIRED' ||
    payment.status === 'FAILED' ||
    (payment.status === 'CREATED' &&
      (ttlPassed || reservation.status === 'EXPIRED' || reservation.status === 'CANCELLED'));
  if (!late) return false;

  await deps.db.transaction(async (tx) => {
    await tx
      .update(reservationPayments)
      .set({ authorizationId: authId, status: 'VOID_PENDING', updatedAt: now })
      .where(eq(reservationPayments.id, payment.id));
    await enqueueDepositVoid(tx, {
      reservationId: reservation.id,
      branchId: reservation.branchId,
      payment: { id: payment.id, authorizationId: authId },
      keepReservationStatus: true,
      ...(payment.paymentKind === 'INITIAL' ? { notify: 'PAYMENT_EXPIRED_VOIDED' as const } : {}),
      now,
    });
    await writeActivityLog(tx, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_LATE_AUTH_VOIDED',
      targetType: 'PAYMENT',
      targetId: payment.id,
      targetSummary: reservation.reservationCode,
      details: 'PAYMENT.AUTHORIZATION.CREATED webhook after TTL expiry',
    });
  });
  triggerOutboxImmediate(deps.notifications.outbox);
  return true;
}

async function findPaymentForCapture(deps: PaymentServiceDeps, resource: WebhookResource) {
  const captureId = resource.id ? String(resource.id) : null;
  const authId = relatedId(resource, 'authorization_id');
  if (captureId) {
    const [byCapture] = await deps.db
      .select()
      .from(reservationPayments)
      .where(eq(reservationPayments.captureId, captureId))
      .limit(1);
    if (byCapture) return byCapture;
  }
  if (!authId) return null;
  const [byAuth] = await deps.db
    .select()
    .from(reservationPayments)
    .where(eq(reservationPayments.authorizationId, authId))
    .limit(1);
  return byAuth ?? null;
}

// PAYMENT.CAPTURE.COMPLETED: converges a capture whose outbox job did not record it (split-brain).
async function handleCaptureCompletedWebhook(
  deps: PaymentServiceDeps,
  resource: WebhookResource,
  now: Date,
): Promise<boolean> {
  const payment = await findPaymentForCapture(deps, resource);
  if (!payment) return false;
  const breakdown = resource.seller_receivable_breakdown as
    | { paypal_fee?: unknown; net_amount?: unknown }
    | undefined;
  const fee = moneyValue(breakdown?.paypal_fee);
  const net = moneyValue(breakdown?.net_amount);
  if (payment.status !== 'AUTHORIZED' && payment.status !== 'CAPTURE_DECLINED') {
    // Already recorded by the outbox handler: only backfill a missing fee breakdown.
    if (payment.status === 'CAPTURED' && payment.providerFee == null && fee != null) {
      await deps.db
        .update(reservationPayments)
        .set({ providerFee: fee.toFixed(2), netAmount: net?.toFixed(2) ?? null, updatedAt: now })
        .where(eq(reservationPayments.id, payment.id));
    }
    return true;
  }
  const amount = moneyValue(resource.amount) ?? Number(payment.authorizedAmount);
  await deps.db.transaction(async (tx) => {
    await tx
      .update(reservationPayments)
      .set({
        status: 'CAPTURED',
        captureId: String(resource.id),
        capturedAmount: amount.toFixed(2),
        providerFee: fee?.toFixed(2) ?? null,
        netAmount: net?.toFixed(2) ?? null,
        capturedAt: now,
        updatedAt: now,
      })
      .where(eq(reservationPayments.id, payment.id));
    await tx
      .update(reservations)
      .set({ depositStatus: 'CAPTURED', updatedAt: now })
      .where(eq(reservations.id, payment.reservationId));
    await writeActivityLog(tx, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_RECONCILE',
      targetType: 'PAYMENT',
      targetId: payment.id,
      targetSummary: `$${amount.toFixed(2)} USD`,
      details: 'PAYMENT.CAPTURE.COMPLETED webhook',
    });
  });
  return true;
}

// PAYMENT.CAPTURE.DENIED: asynchronous decline (payment-and-deposit-policy.md 4.6.0).
async function handleCaptureDeniedWebhook(
  deps: PaymentServiceDeps,
  resource: WebhookResource,
  now: Date,
): Promise<boolean> {
  const payment = await findPaymentForCapture(deps, resource);
  if (!payment) return false;
  if (payment.status === 'CAPTURE_DECLINED') return true;
  await deps.db.transaction(async (tx) => {
    await tx
      .update(reservationPayments)
      .set({ status: 'CAPTURE_DECLINED', updatedAt: now })
      .where(eq(reservationPayments.id, payment.id));
    await tx
      .update(reservations)
      .set({ depositStatus: 'CAPTURE_DECLINED', updatedAt: now })
      .where(eq(reservations.id, payment.reservationId));
    await writeActivityLog(tx, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_CAPTURE_DECLINED',
      targetType: 'PAYMENT',
      targetId: payment.id,
      targetSummary: `$${payment.authorizedAmount} USD`,
      details: 'PAYMENT.CAPTURE.DENIED webhook',
    });
    await enqueueCaptureDeclinedNotifications(tx, deps.notifications, payment.reservationId, Number(payment.authorizedAmount));
  });
  triggerOutboxImmediate(deps.notifications.outbox);
  return true;
}

// PAYMENT.CAPTURE.REFUNDED: resource is the refund; its "up" link points at the capture. A Stripe step has only the link.
async function handleCaptureRefundedWebhook(
  deps: PaymentServiceDeps,
  resource: WebhookResource,
  now: Date,
): Promise<boolean> {
  const links = (resource.links as Array<{ rel?: string; href?: string }> | undefined) ?? [];
  const captureId = links.find((l) => l.rel === 'up')?.href?.split('/').pop() ?? null;
  if (!captureId) return false;
  const [payment] = await deps.db
    .select()
    .from(reservationPayments)
    .where(eq(reservationPayments.captureId, captureId))
    .limit(1);
  if (!payment || !payment.capturedAmount) return false;

  const refundId = resource.id ? String(resource.id) : null;
  const payable = resource.seller_payable_breakdown as
    | { total_refunded_amount?: unknown; paypal_fee?: unknown }
    | undefined;
  // Stripe: ask for the current total. The event may be old, or (older API versions) only the released rest of a partial capture.
  const total =
    payment.provider === 'stripe'
      ? ((await deps.payment.getCapture({ captureId })).refundedAmountUsd ?? 0)
      : moneyValue(payable?.total_refunded_amount);
  if (total === 0) return false;
  const thisFee = moneyValue(payable?.paypal_fee);
  const prevFee = payment.refundedFee != null ? Number(payment.refundedFee) : null;
  // Our own refund keeps the fee the outbox recorded; a PayPal-side refund adds its returned fee.
  const refundedFee =
    payment.refundId === refundId ? (prevFee ?? thisFee) : thisFee != null ? (prevFee ?? 0) + thisFee : prevFee;
  const thisRefund = moneyValue(resource.amount) ?? 0;
  const previous = Number(payment.refundedAmount ?? 0);
  // Our own refund (same refund id) is already counted; a PayPal-side refund adds on top.
  const refunded = total ?? (payment.refundId === refundId ? previous : previous + thisRefund);
  const status = refunded >= Number(payment.capturedAmount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  await deps.db.transaction(async (tx) => {
    await tx
      .update(reservationPayments)
      .set({
        status,
        refundedAmount: refunded.toFixed(2),
        refundedFee: refundedFee != null ? refundedFee.toFixed(2) : null,
        ...(payment.refundId || !refundId ? {} : { refundId }),
        refundedAt: payment.refundedAt ?? now,
        updatedAt: now,
      })
      .where(eq(reservationPayments.id, payment.id));
    await tx
      .update(reservations)
      .set({ depositStatus: status, updatedAt: now })
      .where(eq(reservations.id, payment.reservationId));
  });
  return true;
}

// 9.1 POST /webhooks/paypal
export async function handlePayPalWebhook(
  deps: PaymentServiceDeps,
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>,
) {
  if (deps.paypalWebhookId) {
    const valid = await deps.payment.verifyWebhookSignature({
      headers,
      body: payload,
      webhookId: deps.paypalWebhookId,
    });
    if (!valid) throw new UnauthorizedError('Invalid PayPal webhook signature.');
  }

  const externalEventId = String(payload.id ?? '');
  const eventType = String(payload.event_type ?? '');
  if (!externalEventId || !eventType) {
    throw new ValidationError('Missing PayPal webhook id or event_type.');
  }

  return processPaymentWebhook(deps, {
    provider: 'paypal',
    id: externalEventId,
    type: eventType,
    payload,
    steps: [[eventType, (payload.resource ?? {}) as WebhookResource]],
  });
}

// POST /webhooks/stripe. Stripe events are replayed as the PayPal-shaped steps below, so both providers share one
// state machine. Captures are not replayed: ours are recorded when the API call returns.
export async function handleStripeWebhook(
  deps: PaymentServiceDeps,
  signature: string | undefined,
  rawBody: string,
) {
  if (!deps.stripeWebhookSecret || !signature || !verifyStripeSignature(rawBody, signature, deps.stripeWebhookSecret, deps.clock.now().getTime())) {
    throw new UnauthorizedError('Invalid Stripe webhook signature.');
  }
  const payload = JSON.parse(rawBody) as { id?: string; type?: string; data?: { object?: Record<string, unknown> } };
  const pi = payload.data?.object ?? {};
  if (!payload.id || !payload.type) throw new ValidationError('Missing Stripe event id or type.');
  const id = String(pi.id ?? '');
  const steps: Array<[string, WebhookResource]> =
    payload.type === 'payment_intent.amount_capturable_updated'
      ? [
          // The card hold exists: void it if it came too late, else confirm the reservation the browser left open.
          ['PAYMENT.AUTHORIZATION.CREATED', { id, supplementary_data: { related_ids: { order_id: id } } }],
          ['CHECKOUT.ORDER.APPROVED', { id }],
        ]
      : payload.type === 'setup_intent.succeeded'
        ? // The card was saved but the browser never reported it: confirm the reservation it left open.
          [['CHECKOUT.ORDER.APPROVED', { id }]]
        : payload.type === 'payment_intent.canceled'
        ? [[isStripeHoldExpired(pi.cancellation_reason as string | null | undefined) ? 'PAYMENT.AUTHORIZATION.EXPIRED' : 'PAYMENT.AUTHORIZATION.VOIDED', { id }]]
        : payload.type === 'charge.refunded'
        ? [['PAYMENT.CAPTURE.REFUNDED', { links: [{ rel: 'up', href: id }] }]]
        : [];
  // A charge carries the payer's name and email, also for Squarespace orders on the same account: only its id is stored.
  const stored = pi.object === 'charge' || payload.type.startsWith('charge.') ? { ...payload, data: { object: { id } } } : payload;
  return processPaymentWebhook(deps, { provider: 'stripe', id: payload.id, type: payload.type, payload: stored as Record<string, unknown>, steps });
}

async function processPaymentWebhook(
  deps: PaymentServiceDeps,
  event: {
    provider: 'paypal' | 'stripe';
    id: string;
    type: string;
    payload: Record<string, unknown>;
    steps: Array<[string, WebhookResource]>;
  },
) {
  return processWebhookEventOnce(
    deps.db,
    { provider: event.provider, externalEventId: event.id, eventType: event.type, payload: event.payload },
    () => deps.clock.now(),
    () => applyPaymentWebhookSteps(deps, event),
  );
}

async function applyPaymentWebhookSteps(
  deps: PaymentServiceDeps,
  event: { provider: 'paypal' | 'stripe'; steps: Array<[string, WebhookResource]> },
): Promise<boolean> {
  const now = deps.clock.now();
  let processed = false;
  // First step that applies wins (a Stripe event can mean one of two PayPal-shaped steps).
  for (const [eventType, resource] of event.steps) {
    if (processed) break;

    if (eventType === 'CHECKOUT.ORDER.APPROVED' && resource.id) {
      const orderId = String(resource.id);
      const [payRow] = await deps.db
        .select()
        .from(reservationPayments)
        .where(eq(reservationPayments.orderId, orderId))
        .limit(1);
      if (payRow && payRow.status === 'CREATED') {
        const [resRow] = await deps.db
          .select()
          .from(reservations)
          .where(eq(reservations.id, payRow.reservationId))
          .limit(1);
        if (resRow && resRow.status === 'PENDING_PAYMENT') {
          await authorizePublicReservation(deps, {
            reservationCode: resRow.reservationCode,
            orderId,
          }).catch(() => undefined);
          processed = true;
        }
      }
    } else if (eventType === 'PAYMENT.AUTHORIZATION.VOIDED' && resource.id) {
      const authId = String(resource.id);
      const updated = await deps.db
        .update(reservationPayments)
        .set({ status: 'VOIDED', voidedAt: now, updatedAt: now })
        .where(eq(reservationPayments.authorizationId, authId))
        .returning({ reservationId: reservationPayments.reservationId });
      if (updated[0]) {
        // A replaced hold (re-authorization) must not flip the reservation while a newer hold is active.
        await deps.db
          .update(reservations)
          .set({ depositStatus: 'VOIDED', updatedAt: now })
          .where(
            and(
              eq(reservations.id, updated[0].reservationId),
              sql`NOT EXISTS (SELECT 1 FROM reservation_payments rp WHERE rp.reservation_id = ${reservations.id} AND rp.status IN ('AUTHORIZED','CARD_SAVED'))`,
            ),
          );
        processed = true;
      }
    } else if (eventType === 'PAYMENT.AUTHORIZATION.CREATED' && resource.id) {
      processed = await handleLateAuthorizationWebhook(deps, resource, now);
    } else if (eventType === 'PAYMENT.CAPTURE.COMPLETED' && resource.id) {
      processed = await handleCaptureCompletedWebhook(deps, resource, now);
    } else if (eventType === 'PAYMENT.CAPTURE.DENIED') {
      processed = await handleCaptureDeniedWebhook(deps, resource, now);
    } else if (eventType === 'PAYMENT.CAPTURE.REFUNDED') {
      processed = await handleCaptureRefundedWebhook(deps, resource, now);
    } else if (eventType === 'PAYMENT.AUTHORIZATION.EXPIRED' && resource.id) {
      const authId = String(resource.id);
      const [before] = await deps.db
        .select()
        .from(reservationPayments)
        .where(eq(reservationPayments.authorizationId, authId))
        .limit(1);
      await deps.db
        .update(reservationPayments)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(eq(reservationPayments.authorizationId, authId));
      // Only the reservation's active hold drives deposit_status (api 9.1).
      if (before?.status === 'AUTHORIZED') {
        await deps.db
          .update(reservations)
          .set({ depositStatus: 'EXPIRED', updatedAt: now })
          .where(eq(reservations.id, before.reservationId));
      }
      if (before) {
        await writeActivityLog(deps.db, {
          actorType: 'SYSTEM',
          action: 'PAYMENT_EXPIRE',
          targetType: 'PAYMENT',
          targetId: before.id,
          targetSummary: authId,
          details: 'PAYMENT.AUTHORIZATION.EXPIRED webhook',
        });
      }
      await sendDevAlertTelegram(
        deps.notifications.outbox,
        'PAYMENT_AUTH_EXPIRED',
        `[예약] 예약금 - ${event.provider === 'stripe' ? 'Stripe' : 'PayPal'} 가승인 만료\nAuthorization ID: ${authId}`,
      );
      processed = true;
    }
  }

  return processed;
}
