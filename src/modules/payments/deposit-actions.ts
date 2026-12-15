import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  type CaptureReason,
  type PaymentStatus,
} from '../../infra/db/schema/index.js';
import { ConflictError } from '../../infra/http/errors.js';
import { addDaysYmd, kstDateTimeToUtc } from '../slots/policy.js';
import { enqueueOutboxJob, processOutboxBatch, type OutboxDeps } from '../notifications/outbox.js';

// Shared by admin status change, self-manage cancel and batches (payment-and-deposit-policy.md 4).
export type DepositAction = 'VOID' | 'CAPTURE_50' | 'CAPTURE_100';
// Customer mail the outbox handler sends after PayPal succeeds (notification-and-template-policy.md 2).
export type DepositNotice =
  | 'DEPOSIT_VOIDED'
  | 'DEPOSIT_CAPTURED'
  | 'DEPOSIT_REFUNDED'
  | 'PAYMENT_EXPIRED_VOIDED';

type DbLike = Pick<Db, 'select' | 'insert' | 'update'>;
type ActivePayment = typeof reservationPayments.$inferSelect;

export function defaultDepositAction(penaltyRate: 0 | 50 | 100): DepositAction {
  return penaltyRate === 0 ? 'VOID' : penaltyRate === 50 ? 'CAPTURE_50' : 'CAPTURE_100';
}

export async function findActiveAuthorizedPayment(
  db: Pick<Db, 'select'>,
  reservationId: string,
  status: 'AUTHORIZED' | 'CARD_SAVED' = 'AUTHORIZED',
): Promise<ActivePayment | null> {
  const [row] = await db
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, reservationId),
        eq(reservationPayments.status, status),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function enqueueDepositVoid(
  db: DbLike,
  input: {
    reservationId: string;
    branchId: string;
    payment: Pick<ActivePayment, 'id' | 'authorizationId'>;
    // true when the reservation's deposit_status must not change (replaced / late holds).
    keepReservationStatus?: boolean;
    notify?: DepositNotice;
    now?: Date;
    reviveDead?: boolean;
  },
): Promise<void> {
  await enqueueOutboxJob(db, {
    jobType: 'PAYPAL_VOID',
    ...(input.reviveDead ? { reviveDead: true } : {}),
    reservationId: input.reservationId,
    paymentId: input.payment.id,
    requestKey: `void:${input.payment.id}`,
    ...(input.now ? { nextAttemptAt: input.now } : {}),
    payload: {
      paymentId: input.payment.id,
      authorizationId: input.payment.authorizationId,
      branchId: input.branchId,
      ...(input.keepReservationStatus ? { keepReservationStatus: true } : {}),
      ...(input.notify ? { notify: input.notify } : {}),
    },
  });
}

export async function enqueueDepositCapture(
  db: DbLike,
  input: {
    reservationId: string;
    branchId: string;
    payment: Pick<ActivePayment, 'id' | 'authorizationId' | 'authorizedAmount'>;
    penaltyRate: 50 | 100;
    captureReason: CaptureReason;
    now?: Date;
    reviveDead?: boolean;
  },
): Promise<{ amountUsd: number }> {
  const amountUsd = Number(((Number(input.payment.authorizedAmount) * input.penaltyRate) / 100).toFixed(2));
  await enqueueOutboxJob(db, {
    jobType: 'PAYPAL_CAPTURE',
    ...(input.reviveDead ? { reviveDead: true } : {}),
    reservationId: input.reservationId,
    paymentId: input.payment.id,
    requestKey: `capture:${input.payment.id}`,
    ...(input.now ? { nextAttemptAt: input.now } : {}),
    payload: {
      paymentId: input.payment.id,
      authorizationId: input.payment.authorizationId,
      amountUsd,
      penaltyRate: input.penaltyRate,
      captureReason: input.captureReason,
      branchId: input.branchId,
      notify: 'DEPOSIT_CAPTURED',
    },
  });
  return { amountUsd };
}

// Enqueues VOID / CAPTURE_50 / CAPTURE_100 for the active payment; returns amounts for the cancel mail.
export async function enqueueDepositAction(
  db: DbLike,
  input: {
    reservationId: string;
    branchId: string;
    payment: ActivePayment;
    action: DepositAction;
    captureReason: CaptureReason;
    notifyOnVoid?: DepositNotice;
    now?: Date;
    reviveDead?: boolean;
  },
): Promise<{ penaltyRate: 0 | 50 | 100; penaltyAmountUsd: number; releaseAmountUsd: number }> {
  const authorized = Number(input.payment.authorizedAmount);
  if (input.action === 'VOID') {
    await enqueueDepositVoid(db, {
      reservationId: input.reservationId,
      branchId: input.branchId,
      payment: input.payment,
      ...(input.notifyOnVoid ? { notify: input.notifyOnVoid } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.reviveDead ? { reviveDead: true } : {}),
    });
    return { penaltyRate: 0, penaltyAmountUsd: 0, releaseAmountUsd: authorized };
  }
  const penaltyRate = input.action === 'CAPTURE_50' ? 50 : 100;
  const { amountUsd } = await enqueueDepositCapture(db, {
    reservationId: input.reservationId,
    branchId: input.branchId,
    payment: input.payment,
    penaltyRate,
    captureReason: input.captureReason,
    ...(input.now ? { now: input.now } : {}),
    ...(input.reviveDead ? { reviveDead: true } : {}),
  });
  return {
    penaltyRate,
    penaltyAmountUsd: amountUsd,
    releaseAmountUsd: Number((authorized - amountUsd).toFixed(2)),
  };
}

// One money call per payment at a time: a void must not race a capture/refund still queued or running.
export async function assertNoDepositJobInProgress(db: Pick<Db, 'select'>, paymentId: string): Promise<void> {
  const [busy] = await db
    .select({ jobType: outboxJobs.jobType })
    .from(outboxJobs)
    .where(
      and(
        eq(outboxJobs.paymentId, paymentId),
        inArray(outboxJobs.jobType, ['PAYPAL_VOID', 'PAYPAL_CAPTURE', 'PAYPAL_REFUND']),
        inArray(outboxJobs.status, ['PENDING', 'RUNNING']),
      ),
    )
    .limit(1);
  if (busy) {
    throw new ConflictError('DEPOSIT_JOB_IN_PROGRESS', 'A deposit job for this payment is still being processed.', {
      jobType: busy.jobType,
    });
  }
}

// Runs the queued PayPal job right away; RETRYING means process-outbox keeps retrying it.
export async function runDepositOutbox(
  outbox: OutboxDeps,
  paymentId: string,
  doneStatuses: PaymentStatus[],
): Promise<'COMPLETED' | 'RETRYING'> {
  await processOutboxBatch(outbox, 5, { paymentId });
  const [after] = await outbox.db
    .select({ status: reservationPayments.status })
    .from(reservationPayments)
    .where(eq(reservationPayments.id, paymentId))
    .limit(1);
  return after && doneStatuses.includes(after.status) ? 'COMPLETED' : 'RETRYING';
}

// Admin date change / transfer cannot re-authorize the card: the hold must outlive the
// D+2 auto-void of the new visit date; 04:00 KST leaves margin for the hourly job (payment-and-deposit-policy.md 5.2).
export function assertWithinAuthorizationValidity(
  payment: Pick<ActivePayment, 'expiresAt'> | null,
  nextReservedDate: string,
): void {
  if (!payment?.expiresAt) return;
  const autoVoidAt = kstDateTimeToUtc(addDaysYmd(nextReservedDate, 2), '04:00:00');
  if (autoVoidAt.getTime() > payment.expiresAt.getTime()) {
    throw new ConflictError(
      'REAUTHORIZATION_REQUIRED',
      'The new visit date is beyond the deposit authorization validity. Ask the guest to change the date from the manage link.',
      { depositExpiresAt: payment.expiresAt.toISOString() },
    );
  }
}

// "WBJ-XXXX (지점명)" for staff alerts; falls back to the raw id if the row is gone.
export async function reservationLabel(db: Db, reservationId: string | null): Promise<string> {
  if (!reservationId) return '-';
  const [r] = await db
    .select({ code: reservations.reservationCode, branchName: branches.nameI18n })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  return r ? `${r.code} (${r.branchName.ko})` : reservationId;
}
