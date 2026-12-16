import { eq } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  outboxJobs,
  reservationPayments,
  reservations,
  type CaptureReason,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { sendSystemAlertTelegram, triggerOutboxImmediate, type OutboxDeps } from '../notifications/outbox.js';
import { DEPOSIT_STATUS_KO, depositTelegramTitle } from '../notifications/templates.js';
import { formatKstDate } from '../slots/policy.js';
import {
  enqueueReservationEventNotifications,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import { reservationLabel, type DepositNotice } from './deposit-actions.js';

export function createPayPalOutboxHandler(
  db: Db,
  paymentPort: PaymentProviderPort,
  eventBus: AppEventBus,
  clock: ClockPort,
  alertDeps?: Pick<OutboxDeps, 'db' | 'telegram' | 'clock' | 'consoleOrigin'>,
  // Lazy: the notification config embeds this handler, so it is resolved at call time.
  getNotifications?: () => NotificationRuntimeConfig | undefined,
) {
  // Deposit result mail + staff telegram (notification-and-template-policy.md 2). Never fails the job:
  // PayPal already succeeded, a throw here would only re-run the payment call.
  async function notifyDeposit(
    job: typeof outboxJobs.$inferSelect,
    notice: DepositNotice,
    amounts: { penaltyRate?: number; penaltyAmountUsd?: number; releaseAmountUsd?: number },
  ): Promise<void> {
    const cfg = getNotifications?.();
    if (!cfg || !job.reservationId) return;
    try {
      const [row] = await db
        .select({ reservation: reservations, branch: branches })
        .from(reservations)
        .innerJoin(branches, eq(branches.id, reservations.branchId))
        .where(eq(reservations.id, job.reservationId))
        .limit(1);
      if (!row) return;
      // The "- 예약금:" status line already shows 매입/부분 매입/환불; refunds add the amount.
      const line = notice === 'DEPOSIT_REFUNDED' ? `환불 $${(amounts.releaseAmountUsd ?? 0).toFixed(2)}` : null;
      await enqueueReservationEventNotifications(db, cfg, {
        ...row,
        emailTemplate: notice,
        ...amounts,
        // Late-approval void: customer mail + [업무] alert only; refund: no HQ (ALERT [업무] instead).
        sendTelegram: notice !== 'PAYMENT_EXPIRED_VOIDED',
        telegramTitle: depositTelegramTitle(
          notice,
          row.reservation.status,
          row.reservation.reservedDate,
          formatKstDate(clock.now()),
          amounts.penaltyRate,
        ),
        telegramTargets: notice === 'DEPOSIT_REFUNDED' ? ['BRANCH'] : ['BRANCH', 'HQ'],
        extraTelegramLine: line,
      });
      triggerOutboxImmediate(cfg.outbox);
      if (notice === 'PAYMENT_EXPIRED_VOIDED' && alertDeps) {
        await sendSystemAlertTelegram(
          alertDeps,
          'PAYMENT_EXPIRED_VOIDED',
          `[업무] 지연 승인 가승인 자동 해제\n예약: ${row.reservation.reservationCode} (${row.branch.nameI18n.ko})\n금액: $${Number(row.reservation.depositAmount).toFixed(2)} USD`,
          undefined,
          row.reservation.id,
        );
      }
    } catch {
      // Notification failure must not roll back or retry a settled PayPal call.
    }
  }

  // A retried job (claim expired or previous attempt failed) may already be done at PayPal
  // (split-brain, payment-and-deposit-policy.md 6.4): converge the DB instead of calling again.
  async function reconcileAudit(job: typeof outboxJobs.$inferSelect, paymentId: string, detail: string) {
    await writeActivityLog(db, {
      actorType: 'SYSTEM',
      action: 'PAYMENT_RECONCILE',
      targetType: 'PAYMENT',
      targetId: paymentId || null,
      targetSummary: job.jobType,
      details: detail,
    });
  }
  async function alertMismatch(job: typeof outboxJobs.$inferSelect, paymentId: string, detail: string) {
    await reconcileAudit(job, paymentId, `mismatch: ${detail}`);
    if (alertDeps) {
      await sendSystemAlertTelegram(
        alertDeps,
        'PG_DB_MISMATCH',
        `[시스템] PG-DB 불일치 (${job.jobType})\n예약 ID: ${job.reservationId ?? '-'}\n${detail}`,
        undefined,
        job.reservationId,
      );
    }
  }
  async function markPayment(job: typeof outboxJobs.$inferSelect, paymentId: string, status: 'VOIDED' | 'EXPIRED', keepReservation: boolean) {
    const now = clock.now();
    await db.transaction(async (tx) => {
      if (paymentId) {
        await tx
          .update(reservationPayments)
          .set({ status, ...(status === 'VOIDED' ? { voidedAt: now } : {}), updatedAt: now })
          .where(eq(reservationPayments.id, paymentId));
      }
      if (job.reservationId && !keepReservation) {
        await tx
          .update(reservations)
          .set({ depositStatus: status, updatedAt: now })
          .where(eq(reservations.id, job.reservationId));
      }
    });
  }

  return async (job: typeof outboxJobs.$inferSelect): Promise<void> => {
    const now = clock.now();
    const p = job.payloadJson as Record<string, unknown>;
    // A staff re-run of a DEAD job carries its own provider key; like a later attempt it checks the provider state first.
    const requestId = p.providerRequestId ? String(p.providerRequestId) : job.requestKey;
    const recheck = job.attempts > 1 || !!p.providerRequestId;

    if (job.jobType === 'PAYPAL_VOID') {
      const authorizationId = String(p.authorizationId);
      const paymentId = job.paymentId ?? String(p.paymentId ?? '');
      const keepReservationStatus = Boolean(p.keepReservationStatus);

      const remote = recheck ? (await paymentPort.getAuthorization({ authorizationId })).status : null;
      if (remote === 'EXPIRED') {
        await markPayment(job, paymentId, 'EXPIRED', keepReservationStatus);
        await reconcileAudit(job, paymentId, `authorization ${authorizationId} already EXPIRED`);
        return;
      }
      if (remote && remote !== 'VOIDED' && remote !== 'CREATED' && remote !== 'PENDING') {
        await alertMismatch(job, paymentId, `void requested but authorization ${authorizationId} is ${remote}`);
        return;
      }
      if (remote === 'VOIDED') {
        await reconcileAudit(job, paymentId, `authorization ${authorizationId} already VOIDED`);
      } else {
        await paymentPort.voidAuthorization({
          authorizationId,
          requestId,
        });
      }

      await db.transaction(async (tx) => {
        if (paymentId) {
          await tx
            .update(reservationPayments)
            .set({
              status: 'VOIDED',
              penaltyRate: 0,
              voidedAt: now,
              updatedAt: now,
            })
            .where(eq(reservationPayments.id, paymentId));
        }
        if (job.reservationId && !keepReservationStatus) {
          await tx
            .update(reservations)
            .set({
              depositStatus: 'VOIDED',
              updatedAt: now,
            })
            .where(eq(reservations.id, job.reservationId));
        }
      });

      if (p.notify) await notifyDeposit(job, p.notify as DepositNotice, {});

      eventBus.emit({
        type: 'PAYMENT_CHANGED',
        branchId: p.branchId ? String(p.branchId) : null,
        reservationId: job.reservationId,
        occurredAt: now.toISOString(),
      });
      return;
    }

    if (job.jobType === 'PAYPAL_CAPTURE') {
      const authorizationId = String(p.authorizationId);
      const paymentId = job.paymentId ?? String(p.paymentId ?? '');
      const amountUsd = Number(p.amountUsd);
      const penaltyRate = Number(p.penaltyRate ?? 100);
      const captureReason = (p.captureReason as CaptureReason | undefined) ?? 'ADMIN_MANUAL';

      // CAPTURED remotely: re-send with the same PayPal-Request-Id, PayPal replays the original capture.
      const remote = recheck ? (await paymentPort.getAuthorization({ authorizationId })).status : null;
      if (remote === 'VOIDED' || remote === 'EXPIRED') {
        await markPayment(job, paymentId, remote, false);
        await alertMismatch(job, paymentId, `capture requested but authorization ${authorizationId} is ${remote}`);
        return;
      }

      let res: Awaited<ReturnType<PaymentProviderPort['captureAuthorization']>>;
      try {
        res = await paymentPort.captureAuthorization({
          authorizationId,
          amountUsd,
          finalCapture: true,
          requestId,
        });
      } catch (err) {
        // 422 = PayPal refused the capture itself. A hold that is gone is reconciled; a card/payer refusal is a
        // final decline (payment policy 4.6.0). Any other 4xx is our request or credentials: stays DEAD + alert.
        if (!(err instanceof ExternalProviderError) || err.httpStatus !== 422) throw err;
        const status = (await paymentPort.getAuthorization({ authorizationId })).status;
        if (status === 'VOIDED' || status === 'EXPIRED') {
          await markPayment(job, paymentId, status, false);
          await alertMismatch(job, paymentId, `capture requested but authorization ${authorizationId} is ${status}`);
          return;
        }
        if (!/INSTRUMENT_DECLINED|PAYER_CANNOT_PAY|TRANSACTION_REFUSED|PAYMENT_DENIED/.test(err.message)) throw err;
        res = { captureId: '', capturedAmountUsd: 0, paypalFeeUsd: null, netAmountUsd: null, declined: true, raw: { error: err.message } };
      }

      if (res.declined) {
        await db.transaction(async (tx) => {
          if (paymentId) {
            await tx
              .update(reservationPayments)
              .set({ status: 'CAPTURE_DECLINED', rawPayload: res.raw ?? null, updatedAt: now })
              .where(eq(reservationPayments.id, paymentId));
          }
          if (job.reservationId) {
            await tx
              .update(reservations)
              .set({ depositStatus: 'CAPTURE_DECLINED', updatedAt: now })
              .where(eq(reservations.id, job.reservationId));
          }
        });
        await writeActivityLog(db, {
          actorType: 'SYSTEM',
          action: 'PAYMENT_CAPTURE_DECLINED',
          targetType: 'PAYMENT',
          targetId: paymentId || null,
          targetSummary: `$${amountUsd.toFixed(2)} USD`,
          details: `reservationId=${job.reservationId ?? '-'}`,
        });
        if (alertDeps) {
          await sendSystemAlertTelegram(
            alertDeps,
            'CAPTURE_DECLINED',
            `[업무] 예약금 매입 거절 (카드사 거절, 재청구 불가)\n예약: ${await reservationLabel(db, job.reservationId)}\n금액: $${amountUsd.toFixed(2)} USD`,
            undefined,
            job.reservationId,
          );
        }
      } else {
        await db.transaction(async (tx) => {
          if (paymentId) {
            await tx
              .update(reservationPayments)
              .set({
                status: 'CAPTURED',
                captureId: res.captureId,
                capturedAmount: res.capturedAmountUsd.toFixed(2),
                paypalFee: res.paypalFeeUsd != null ? res.paypalFeeUsd.toFixed(2) : null,
                netAmount: res.netAmountUsd != null ? res.netAmountUsd.toFixed(2) : null,
                penaltyRate,
                captureReason,
                capturedAt: now,
                rawPayload: res.raw ?? null,
                updatedAt: now,
              })
              .where(eq(reservationPayments.id, paymentId));
          }
          if (job.reservationId) {
            await tx
              .update(reservations)
              .set({ depositStatus: 'CAPTURED', updatedAt: now })
              .where(eq(reservations.id, job.reservationId));
          }
        });
        if (p.notify) {
          await notifyDeposit(job, 'DEPOSIT_CAPTURED', {
            penaltyRate,
            penaltyAmountUsd: res.capturedAmountUsd,
          });
        }
      }

      eventBus.emit({
        type: 'PAYMENT_CHANGED',
        branchId: p.branchId ? String(p.branchId) : null,
        reservationId: job.reservationId,
        occurredAt: now.toISOString(),
      });
      return;
    }

    if (job.jobType === 'PAYPAL_REFUND') {
      const captureId = String(p.captureId);
      const paymentId = job.paymentId ?? String(p.paymentId ?? '');
      const amountUsd = Number(p.amountUsd);
      const isFull = Boolean(p.isFull);
      const note = p.reason ? String(p.reason) : undefined;

      const remote = recheck ? (await paymentPort.getCapture({ captureId })).status : null;
      const alreadyRefunded = remote === 'REFUNDED' || (remote === 'PARTIALLY_REFUNDED' && !isFull);
      if (alreadyRefunded) await reconcileAudit(job, paymentId, `capture ${captureId} already ${remote}`);
      const res: { refundId: string | null; refundedAmountUsd: number; refundedFeeUsd: number | null; raw?: Record<string, unknown> } =
        alreadyRefunded
          ? { refundId: null, refundedAmountUsd: amountUsd, refundedFeeUsd: null }
          : await paymentPort.refundCapture({
              captureId,
              amountUsd,
              ...(note ? { note } : {}),
              requestId,
            });

      const nextStatus = isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
      await db.transaction(async (tx) => {
        if (paymentId) {
          await tx
            .update(reservationPayments)
            .set({
              status: nextStatus,
              refundId: res.refundId,
              refundedAmount: res.refundedAmountUsd.toFixed(2),
              ...(res.refundedFeeUsd != null ? { refundedFee: res.refundedFeeUsd.toFixed(2) } : {}),
              refundedAt: now,
              rawPayload: res.raw ?? null,
              updatedAt: now,
            })
            .where(eq(reservationPayments.id, paymentId));
        }
        if (job.reservationId) {
          await tx
            .update(reservations)
            .set({ depositStatus: nextStatus, updatedAt: now })
            .where(eq(reservations.id, job.reservationId));
        }
      });

      await notifyDeposit(job, 'DEPOSIT_REFUNDED', { releaseAmountUsd: res.refundedAmountUsd });

      if (alertDeps && job.reservationId) {
        await sendSystemAlertTelegram(
          alertDeps,
          'DEPOSIT_REFUNDED',
          `[업무] 예약금 환불 완료\n예약: ${await reservationLabel(db, job.reservationId)}\n환불액: $${res.refundedAmountUsd.toFixed(2)} USD (${DEPOSIT_STATUS_KO[nextStatus] ?? nextStatus})`,
          undefined,
          job.reservationId,
        );
      }

      eventBus.emit({
        type: 'PAYMENT_CHANGED',
        branchId: p.branchId ? String(p.branchId) : null,
        reservationId: job.reservationId,
        occurredAt: now.toISOString(),
      });
    }
  };
}
