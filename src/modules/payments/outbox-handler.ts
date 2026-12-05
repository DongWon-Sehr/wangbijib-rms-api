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
import { writeActivityLog } from '../audit/activity-log.js';
import { sendSystemAlertTelegram, triggerOutboxImmediate, type OutboxDeps } from '../notifications/outbox.js';
import {
  enqueueReservationEventNotifications,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import type { DepositNotice } from './deposit-actions.js';

export function createPayPalOutboxHandler(
  db: Db,
  paymentPort: PaymentProviderPort,
  eventBus: AppEventBus,
  clock: ClockPort,
  alertDeps?: Pick<OutboxDeps, 'db' | 'telegram' | 'clock'>,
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
      const usd = (n: number | undefined) => `$${(n ?? 0).toFixed(2)}`;
      const line =
        notice === 'DEPOSIT_CAPTURED'
          ? `보증금 매입 ${usd(amounts.penaltyAmountUsd)} (${amounts.penaltyRate ?? 100}%)`
          : notice === 'DEPOSIT_REFUNDED'
            ? `보증금 환불 ${usd(amounts.releaseAmountUsd)}`
            : `보증금 해제 ${usd(amounts.releaseAmountUsd ?? Number(row.reservation.depositAmount))}`;
      await enqueueReservationEventNotifications(db, cfg, {
        ...row,
        emailTemplate: notice,
        ...amounts,
        // Late-approval void: customer mail + [업무] alert only; refund: no HQ (ALERT [업무] instead).
        sendTelegram: notice !== 'PAYMENT_EXPIRED_VOIDED',
        telegramTag: '[보증금]',
        telegramTargets: notice === 'DEPOSIT_REFUNDED' ? ['BRANCH'] : ['BRANCH', 'HQ'],
        extraTelegramLine: line,
      });
      triggerOutboxImmediate(cfg.outbox);
      if (notice === 'PAYMENT_EXPIRED_VOIDED' && alertDeps) {
        await sendSystemAlertTelegram(
          alertDeps,
          'PAYMENT_EXPIRED_VOIDED',
          `[업무] 지연 승인 가승인 자동 해제\n예약: ${row.reservation.reservationCode} (${row.branch.nameI18n.ko})\n금액: $${Number(row.reservation.depositAmount).toFixed(2)} USD`,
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

    if (job.jobType === 'PAYPAL_VOID') {
      const authorizationId = String(p.authorizationId);
      const paymentId = job.paymentId ?? String(p.paymentId ?? '');
      const keepReservationStatus = Boolean(p.keepReservationStatus);

      const remote = job.attempts > 1 ? (await paymentPort.getAuthorization({ authorizationId })).status : null;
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
          requestId: job.requestKey,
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
      const remote = job.attempts > 1 ? (await paymentPort.getAuthorization({ authorizationId })).status : null;
      if (remote === 'VOIDED' || remote === 'EXPIRED') {
        await markPayment(job, paymentId, remote, false);
        await alertMismatch(job, paymentId, `capture requested but authorization ${authorizationId} is ${remote}`);
        return;
      }

      const res = await paymentPort.captureAuthorization({
        authorizationId,
        amountUsd,
        finalCapture: true,
        requestId: job.requestKey,
      });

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
            `[업무] 보증금 매입 거절 (CAPTURE_DECLINED)\n예약 ID: ${job.reservationId ?? '-'}\n금액: $${amountUsd.toFixed(2)} USD`,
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

      const remote = job.attempts > 1 ? (await paymentPort.getCapture({ captureId })).status : null;
      const alreadyRefunded = remote === 'REFUNDED' || (remote === 'PARTIALLY_REFUNDED' && !isFull);
      if (alreadyRefunded) await reconcileAudit(job, paymentId, `capture ${captureId} already ${remote}`);
      const res: { refundId: string | null; refundedAmountUsd: number; raw?: Record<string, unknown> } =
        alreadyRefunded
          ? { refundId: null, refundedAmountUsd: amountUsd }
          : await paymentPort.refundCapture({
              captureId,
              amountUsd,
              ...(note ? { note } : {}),
              requestId: job.requestKey,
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
        const [r] = await db
          .select({ code: reservations.reservationCode, branchName: branches.nameI18n })
          .from(reservations)
          .innerJoin(branches, eq(branches.id, reservations.branchId))
          .where(eq(reservations.id, job.reservationId))
          .limit(1);
        await sendSystemAlertTelegram(
          alertDeps,
          'DEPOSIT_REFUNDED',
          `[업무] 보증금 환불 완료\n예약: ${r?.code ?? job.reservationId} (${r?.branchName.ko ?? ''})\n환불액: $${res.refundedAmountUsd.toFixed(2)} USD (${nextStatus})`,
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
