import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  webhookEvents,
} from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../infra/http/errors.js';
import { parseManageToken, verifyManageToken } from '../../infra/http/manage-token.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { acquireAdvisoryLocks, slotLockKey } from '../../infra/lock/advisory-lock.js';
import { assertSlotBookable } from '../reservations/policy.js';
import { loadSingleSlotBookabilityData } from '../reservations/repo.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import {
  enqueueOutboxJob,
  processOutboxBatch,
  sendSystemAlertTelegram,
  triggerOutboxImmediate,
  type OutboxDeps,
} from '../notifications/outbox.js';
import {
  enqueueReservationEventNotifications,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import {
  enqueueDepositVoid,
  findActiveAuthorizedPayment,
  runDepositOutbox,
} from './deposit-actions.js';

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
  if (row.reservation.status === 'CONFIRMED' && payRow.status === 'AUTHORIZED') {
    return {
      reservationCode: row.reservation.reservationCode,
      status: 'CONFIRMED' as const,
      depositStatus: 'AUTHORIZED' as const,
      totalAuthorizedAmountUsd: Number(payRow.authorizedAmount),
      depositExpiresAt: payRow.expiresAt ? payRow.expiresAt.toISOString() : null,
    };
  }

  // Late authorization guard (15-min TTL expired)
  const isExpired =
    row.reservation.status === 'EXPIRED' ||
    (row.reservation.pendingExpiresAt != null && row.reservation.pendingExpiresAt <= now);

  const authRes = await deps.payment.authorizeOrder({
    orderId: input.orderId,
    requestId: `auth:${payRow.id}`,
  });

  if (isExpired) {
    await deps.db.transaction(async (tx) => {
      await tx
        .update(reservationPayments)
        .set({
          authorizationId: authRes.authorizationId,
          status: 'VOID_PENDING',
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
        details: 'Late authorization auto-voided after 15m TTL expiry',
      });
    });
    triggerOutboxImmediate(deps.notifications.outbox);
    throw new ConflictError(
      'PAYMENT_TTL_EXPIRED',
      'Payment checkout window (15 minutes) expired. Any authorization hold has been automatically voided.',
    );
  }

  // Verify amount & currency match server-computed deposit
  const expectedAmount = Number(payRow.authorizedAmount);
  if (authRes.currency !== 'USD' || Math.abs(authRes.amountUsd - expectedAmount) > 0.01) {
    await enqueueOutboxJob(deps.db, {
      jobType: 'PAYPAL_VOID',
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
    throw new DomainError(400, 'VALIDATION_ERROR', 'Authorized amount/currency mismatch.');
  }

  const expiresAt = authRes.expiresAt
    ? new Date(authRes.expiresAt)
    : new Date(now.getTime() + 29 * 86_400_000);

  const updated = await deps.db.transaction(async (tx) => {
    await tx
      .update(reservationPayments)
      .set({
        authorizationId: authRes.authorizationId,
        status: 'AUTHORIZED',
        authorizedAt: now,
        expiresAt,
        pendingExpiresAt: null,
        rawPayload: authRes.raw ?? null,
        updatedAt: now,
      })
      .where(eq(reservationPayments.id, payRow.id));

    const [updatedRes] = await tx
      .update(reservations)
      .set({
        status: 'CONFIRMED',
        depositStatus: 'AUTHORIZED',
        depositAmount: expectedAmount.toFixed(2),
        pendingExpiresAt: null,
        version: row.reservation.version + 1,
        updatedAt: now,
      })
      .where(eq(reservations.id, row.reservation.id))
      .returning();

    await writeActivityLog(tx, {
      actorType: 'GUEST',
      actorEmail: row.reservation.guestEmail,
      actorName: row.reservation.guestName,
      action: 'RESERVATION_CREATE',
      targetType: 'RESERVATION',
      targetId: row.reservation.id,
      targetSummary: `${row.reservation.reservationCode} / ${row.reservation.guestName} (${row.reservation.pax})`,
      details: `PayPal authorized $${expectedAmount.toFixed(2)} USD`,
    });
    await writeActivityLog(tx, {
      actorType: 'GUEST',
      actorEmail: row.reservation.guestEmail,
      actorName: row.reservation.guestName,
      action: 'PAYMENT_AUTHORIZE',
      targetType: 'PAYMENT',
      targetId: payRow.id,
      targetSummary: `${row.reservation.reservationCode} / $${expectedAmount.toFixed(2)} USD`,
    });

    return updatedRes!;
  });

  await enqueueReservationEventNotifications(deps.db, deps.notifications, {
    reservation: updated,
    branch: row.branch,
    emailTemplate: 'BOOKING_CONFIRMED',
    telegramTag: '[신규]',
  });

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
    depositStatus: 'AUTHORIZED' as const,
    totalAuthorizedAmountUsd: expectedAmount,
    depositExpiresAt: expiresAt.toISOString(),
  };
}

// 4.7 POST /public/manage/:token/paypal/authorize-additional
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
    totalAuthorizedAmountUsd: Number(pay.authorizedAmount),
    depositExpiresAt: pay.expiresAt ? pay.expiresAt.toISOString() : null,
  });

  if (incPay.status === 'AUTHORIZED') return confirmedResult(row.reservation, incPay);

  const now = deps.clock.now();
  const r = row.reservation;
  const baseVersion = incPay.baseVersion ?? r.version;
  if (incPay.status !== 'CREATED' || baseVersion !== r.version || r.status !== 'CONFIRMED') {
    throw new ConflictError('VERSION_CONFLICT', 'Reservation was modified while payment was pending.');
  }

  const isExpired = incPay.pendingExpiresAt != null && incPay.pendingExpiresAt <= now;
  let authRes: Awaited<ReturnType<PaymentProviderPort['authorizeOrder']>>;
  try {
    authRes = await deps.payment.authorizeOrder({
      orderId: input.orderId,
      requestId: `auth:${incPay.id}`,
    });
  } catch (err) {
    // policy 3.4: only the replacement order fails; the existing reservation and hold are untouched.
    await deps.db
      .update(reservationPayments)
      .set({ status: 'FAILED', updatedAt: now })
      .where(eq(reservationPayments.id, incPay.id));
    if (err instanceof DomainError) throw err;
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
      await enqueueOutboxJob(tx, {
        jobType: 'PAYPAL_VOID',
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

  if (isExpired) {
    await voidNewAuthorization();
    throw new ConflictError('PAYMENT_TTL_EXPIRED', 'Re-authorization checkout window expired.');
  }

  const expectedAmount = Number(incPay.authorizedAmount);
  if (authRes.currency !== 'USD' || Math.abs(authRes.amountUsd - expectedAmount) > 0.01) {
    await voidNewAuthorization();
    throw new DomainError(422, 'PAYMENT_AUTHORIZATION_FAILED', 'Authorized amount/currency mismatch.');
  }

  const expiresAt = authRes.expiresAt
    ? new Date(authRes.expiresAt)
    : new Date(now.getTime() + 29 * 86_400_000);
  const changes = (incPay.pendingChangesJson ?? {}) as {
    pax?: number;
    reservedDate?: string;
    slotTime?: string;
    notes?: string | null;
  };
  const b = row.branch;
  const nextDate = changes.reservedDate ?? r.reservedDate;
  const nextSlotSec = changes.slotTime ? `${changes.slotTime}:00` : r.slotTime;
  const nextPax = changes.pax ?? r.pax;

  let updated: typeof reservations.$inferSelect;
  try {
    if (now.getTime() > r.reservedAt.getTime() - b.modifyCutoffMinutes * 60_000) {
      throw new ConflictError(
        'CUTOFF_EXCEEDED',
        `Modifications must be made at least ${b.modifyCutoffMinutes} minutes before the visit time.`,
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
          bookingCutoffHours: b.bookingCutoffHours,
          holidayUsesSundayHours: b.holidayUsesSundayHours,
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
          depositStatus: 'AUTHORIZED',
          depositAmount: expectedAmount.toFixed(2),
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
          jobType: 'PAYPAL_VOID',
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

      await tx
        .update(reservationPayments)
        .set({
          authorizationId: authRes.authorizationId,
          status: 'AUTHORIZED',
          authorizedAt: now,
          expiresAt,
          pendingExpiresAt: null,
          rawPayload: authRes.raw ?? null,
          updatedAt: now,
        })
        .where(eq(reservationPayments.id, incPay.id));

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
        details: `Guest self-service modification with PayPal re-authorization $${expectedAmount.toFixed(2)} USD`,
      });

      return updatedRes;
    });
  } catch (err) {
    await voidNewAuthorization();
    throw err;
  }
  triggerOutboxImmediate(deps.notifications.outbox);

  await enqueueReservationEventNotifications(deps.db, deps.notifications, {
    reservation: updated,
    branch: b,
    emailTemplate: 'BOOKING_MODIFIED',
    telegramTag: '[변경]',
  });

  deps.notifications.outbox.eventBus.emit({
    type: 'RESERVATION_CHANGED',
    branchId: updated.branchId,
    reservationId: updated.id,
    changeType: 'UPDATED',
    occurredAt: now.toISOString(),
  });

  return confirmedResult(updated, { authorizedAmount: incPay.authorizedAmount, expiresAt });
}

// 6.7 POST /admin/reservations/:id/deposit/void
export async function adminVoidDeposit(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  reason: string | undefined,
  outboxDeps: OutboxDeps,
) {
  const [row] = await db
    .select()
    .from(reservations)
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.branchId);

  const activePay = await findActiveAuthorizedPayment(db, reservationId);
  if (!activePay || !activePay.authorizationId) {
    assertDepositNotSettled(row.depositStatus, ['VOIDED']);
    throw new ValidationError('No active authorized deposit found for this reservation.');
  }

  await enqueueDepositVoid(db, {
    reservationId,
    branchId: row.branchId,
    payment: activePay,
    notify: 'DEPOSIT_VOIDED',
    now: outboxDeps.clock.now(),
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
  if (!row) throw new NotFoundError('Reservation not found.');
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

  if (!capturedPay || !capturedPay.captureId || !capturedPay.capturedAmount) {
    assertDepositNotSettled(row.depositStatus, ['REFUNDED', 'PARTIALLY_REFUNDED']);
    throw new ValidationError('No captured deposit found to refund.');
  }

  const capturedUsd = Number(capturedPay.capturedAmount);
  const amountUsd =
    input.refundRate === 100 ? capturedUsd : Number((capturedUsd * 0.5).toFixed(2));

  await enqueueOutboxJob(db, {
    jobType: 'PAYPAL_REFUND',
    reservationId,
    paymentId: capturedPay.id,
    requestKey: `refund:${capturedPay.id}`,
    nextAttemptAt: outboxDeps.clock.now(),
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

// POST /admin/reservations/:id/deposit/retry
export async function adminRetryDeposit(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  outboxDeps: OutboxDeps,
) {
  const [row] = await db
    .select()
    .from(reservations)
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.branchId);

  const now = outboxDeps.clock.now();
  const deadJobs = await db
    .update(outboxJobs)
    .set({
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: now,
      lockedUntil: null,
      updatedAt: now,
    })
    .where(and(eq(outboxJobs.reservationId, reservationId), eq(outboxJobs.status, 'DEAD')))
    .returning({ id: outboxJobs.id });

  if (!deadJobs.length) {
    throw new ValidationError('No failed (DEAD) deposit jobs to retry.');
  }

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'PAYMENT_RETRY',
    targetType: 'RESERVATION',
    targetId: reservationId,
    targetSummary: row.reservationCode,
    details: `retried=${deadJobs.length}`,
  });

  await processOutboxBatch(outboxDeps, 5);
  return { reservationId, retriedCount: deadJobs.length };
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

  const inserted = await deps.db
    .insert(webhookEvents)
    .values({
      provider: 'paypal',
      externalEventId,
      eventType,
      payloadJson: payload,
      status: 'RECEIVED',
    })
    .onConflictDoNothing({ target: [webhookEvents.provider, webhookEvents.externalEventId] })
    .returning({ id: webhookEvents.id });

  if (!inserted.length) {
    return { duplicate: true, processed: false };
  }

  const webhookId = inserted[0]!.id;
  const now = deps.clock.now();
  const resource = (payload.resource ?? {}) as Record<string, unknown>;
  let processed = false;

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
            sql`NOT EXISTS (SELECT 1 FROM reservation_payments rp WHERE rp.reservation_id = ${reservations.id} AND rp.status = 'AUTHORIZED')`,
          ),
        );
      processed = true;
    }
  } else if (eventType === 'PAYMENT.AUTHORIZATION.EXPIRED' && resource.id) {
    const authId = String(resource.id);
    await deps.db
      .update(reservationPayments)
      .set({ status: 'EXPIRED', updatedAt: now })
      .where(eq(reservationPayments.authorizationId, authId));
    await sendSystemAlertTelegram(
      deps.notifications.outbox,
      'PAYPAL_AUTH_EXPIRED',
      `[시스템] PayPal 가승인 만료 수신\nAuthorization ID: ${authId}`,
    );
    processed = true;
  }

  await deps.db
    .update(webhookEvents)
    .set({ status: processed ? 'PROCESSED' : 'IGNORED', processedAt: now })
    .where(eq(webhookEvents.id, webhookId));

  return { duplicate: false, processed };
}
