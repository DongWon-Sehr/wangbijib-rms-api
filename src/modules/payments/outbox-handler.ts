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
import { sendSystemAlertTelegram, type OutboxDeps } from '../notifications/outbox.js';

export function createPayPalOutboxHandler(
  db: Db,
  paymentPort: PaymentProviderPort,
  eventBus: AppEventBus,
  clock: ClockPort,
  alertDeps?: Pick<OutboxDeps, 'db' | 'telegram' | 'clock'>,
) {
  return async (job: typeof outboxJobs.$inferSelect): Promise<void> => {
    const now = clock.now();
    const p = job.payloadJson as Record<string, unknown>;

    if (job.jobType === 'PAYPAL_VOID') {
      const authorizationId = String(p.authorizationId);
      const paymentId = job.paymentId ?? String(p.paymentId ?? '');
      const keepReservationStatus = Boolean(p.keepReservationStatus);

      await paymentPort.voidAuthorization({
        authorizationId,
        requestId: job.requestKey,
      });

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

      const res = await paymentPort.refundCapture({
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
