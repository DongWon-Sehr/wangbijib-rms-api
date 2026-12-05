import { eq } from 'drizzle-orm';
import { DEPOSIT_MIN_PAX, PAYMENT_TTL_MS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { reservationPayments, reservations } from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import { runIdempotent } from '../../infra/http/idempotency.js';
import {
  acquireAdvisoryLocks,
  customerEmailLockKey,
  customerPhoneLockKey,
  slotLockKey,
} from '../../infra/lock/advisory-lock.js';
import type { BotProtectionPort } from '../../ports/bot-protection.port.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import {
  enqueueReservationEventNotifications,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import { triggerOutboxImmediate } from '../notifications/outbox.js';
import { calcDepositUsd } from '../payments/policy.js';
import { assertAvailabilityPreconditions } from '../slots/policy.js';
import {
  assertSlotBookable,
  deriveGuestCountryCode,
  generateReservationCode,
  normalizeAndValidateGuestName,
  normalizeGuestEmail,
  validateE164Phone,
} from './policy.js';
import {
  expirePendingReservations,
  findCustomerActiveReservations,
  findVisibleBranchInTx,
  loadSingleSlotBookabilityData,
} from './repo.js';
import type { CreatePublicReservationBody, CreatePublicReservationResponse } from './schemas.js';

const IDEMPOTENCY_SCOPE = 'POST:/api/v1/public/reservations';
const MAX_CODE_RETRIES = 5;

export interface CreatePublicReservationDeps {
  db: Db;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  payment?: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
}

export async function createPublicReservation(
  deps: CreatePublicReservationDeps,
  input: {
    idempotencyKey: string;
    body: CreatePublicReservationBody;
    remoteIp?: string;
  },
): Promise<{ status: number; body: CreatePublicReservationResponse }> {
  const { db, clock, botProtection } = deps;
  const { idempotencyKey, body, remoteIp } = input;

  if (!body.policyAgreed) {
    throw new ValidationError('Policy agreement is required.', { field: 'policyAgreed' });
  }

  const guestName = normalizeAndValidateGuestName(body.guestName);
  const guestEmail = normalizeGuestEmail(body.guestEmail);
  const guestPhone = validateE164Phone(body.guestPhone);
  const guestCountryCode = deriveGuestCountryCode(guestPhone);
  const notes = body.notes?.trim() ? body.notes.trim() : null;
  const slotTimeSec = `${body.slotTime}:00`;
  const now = clock.now();

  // Run idempotency BEFORE Turnstile verification so network retries return the cached 201 without re-verifying single-use tokens.
  const result = await runIdempotent<CreatePublicReservationResponse>({
    db,
    key: idempotencyKey,
    scope: IDEMPOTENCY_SCOPE,
    payload: {
      branchSlug: body.branchSlug,
      reservedDate: body.reservedDate,
      slotTime: body.slotTime,
      pax: body.pax,
      guestName,
      guestEmail,
      guestPhone,
      notes,
      locale: body.locale,
      policyAgreed: body.policyAgreed,
      policyVersion: body.policyVersion,
    },
    now,
    run: async () => {
      // External HTTP I/O strictly outside DB transactions (backend-architecture.md 4).
      const verified = await botProtection.verify(body.turnstileToken, remoteIp);
      if (!verified.ok) {
        throw new ValidationError(
          'Bot verification failed.',
          verified.errorCodes ? { errorCodes: verified.errorCodes } : undefined,
          'TURNSTILE_FAILED',
        );
      }

      const created = await db.transaction(async (tx) => {
        const branch = await findVisibleBranchInTx(tx, body.branchSlug);
        if (!branch) {
          throw new NotFoundError('Branch not found.');
        }

        assertAvailabilityPreconditions({
          now,
          branchSlug: branch.slug,
          date: body.reservedDate,
          pax: body.pax,
          branch,
        });

        const requiresDeposit = body.pax >= DEPOSIT_MIN_PAX;
        const depositUsd = requiresDeposit ? calcDepositUsd(body.pax) : 0;
        const pendingExpiresAt = requiresDeposit ? new Date(now.getTime() + PAYMENT_TTL_MS) : null;

        await acquireAdvisoryLocks(tx, [
          slotLockKey(branch.id, body.reservedDate, slotTimeSec),
          customerEmailLockKey(guestEmail),
          customerPhoneLockKey(guestPhone),
        ]);

        const activeCustomerReservations = await findCustomerActiveReservations(
          tx,
          guestEmail,
          guestPhone,
          now,
        );
        const hasConfirmed = activeCustomerReservations.some((r) => r.status === 'CONFIRMED');
        if (hasConfirmed) {
          // Generic message without leaking existing reservation details (reservation-api.md 4.3, 11.1).
          throw new ConflictError(
            'ACTIVE_RESERVATION_EXISTS',
            'An upcoming active reservation already exists. Please use your management link or look up your reservation to modify it.',
          );
        }

        const pendingIds = activeCustomerReservations
          .filter((r) => r.status === 'PENDING_PAYMENT')
          .map((r) => r.id);
        if (pendingIds.length) {
          await expirePendingReservations(tx, pendingIds, now);
        }

        const slotData = await loadSingleSlotBookabilityData(
          tx,
          branch.id,
          body.reservedDate,
          slotTimeSec,
          now,
        );
        assertSlotBookable({
          now,
          branchSlug: branch.slug,
          reservedDate: body.reservedDate,
          slotTime: slotTimeSec,
          bookingCutoffHours: branch.bookingCutoffHours,
          holidayUsesSundayHours: branch.holidayUsesSundayHours,
          ...slotData,
        });

        for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
          const reservationCode = generateReservationCode();
          const [row] = await tx
            .insert(reservations)
            .values({
              reservationCode,
              branchId: branch.id,
              reservedDate: body.reservedDate,
              slotTime: slotTimeSec,
              reservedAt: now, // overwritten by trg_reservations_sync_reserved_at
              pax: body.pax,
              guestName,
              guestEmail,
              guestPhone,
              guestCountryCode,
              locale: body.locale,
              notes,
              status: requiresDeposit ? 'PENDING_PAYMENT' : 'CONFIRMED',
              depositStatus: requiresDeposit ? 'PENDING' : 'NA',
              depositAmount: depositUsd.toFixed(2),
              pendingExpiresAt,
              policyVersion: body.policyVersion,
              policyAgreedAt: now,
            })
            .onConflictDoNothing({ target: reservations.reservationCode })
            .returning();
          if (row) {
            // 9+ deposit bookings are logged on PayPal authorization (payments/service.ts), when they become CONFIRMED.
            if (!requiresDeposit) {
              await writeActivityLog(tx, {
                actorType: 'GUEST',
                actorEmail: guestEmail,
                actorName: guestName,
                action: 'RESERVATION_CREATE',
                targetType: 'RESERVATION',
                targetId: row.id,
                targetSummary: `${row.reservationCode} / ${guestName} (${body.pax})`,
                details: 'Guest online booking',
              });
              if (deps.notifications) {
                await enqueueReservationEventNotifications(tx, deps.notifications, {
                  reservation: row,
                  branch,
                  emailTemplate: 'BOOKING_CONFIRMED',
                  telegramTag: '[신규]',
                });
              }
            }
            return { reservation: row, branch, requiresDeposit, depositUsd, pendingExpiresAt };
          }
        }
        throw new Error('Failed to generate unique reservation code');
      });

      if (created.requiresDeposit) {
        if (!deps.payment) {
          throw new DomainError(502, 'PAYMENT_PROVIDER_ERROR', 'Payment provider is not configured.');
        }
        try {
          const order = await deps.payment.createOrder({
            amountUsd: created.depositUsd,
            referenceId: created.reservation.reservationCode,
            description: `Wangbijib ${created.branch.nameI18n.en} Deposit (${body.pax} guests)`,
            requestId: `order:${created.reservation.id}`,
          });
          await db.insert(reservationPayments).values({
            reservationId: created.reservation.id,
            provider: 'paypal',
            paymentKind: 'INITIAL',
            orderId: order.orderId,
            authorizedAmount: created.depositUsd.toFixed(2),
            currency: 'USD',
            status: 'CREATED',
            pendingExpiresAt: created.pendingExpiresAt,
            rawPayload: order.raw ?? null,
          });
          return {
            status: 201,
            body: {
              data: {
                reservationCode: created.reservation.reservationCode,
                status: 'PENDING_PAYMENT',
                depositStatus: 'PENDING',
                depositAmountUsd: created.depositUsd,
                paymentExpiresAt: created.pendingExpiresAt!.toISOString(),
                paypal: {
                  orderId: order.orderId,
                  currency: 'USD',
                  amount: created.depositUsd.toFixed(2),
                },
              },
            },
          };
        } catch (err) {
          // Compensating transaction: mark reservation EXPIRED so slot is not held
          await db
            .update(reservations)
            .set({
              status: 'EXPIRED',
              depositStatus: 'EXPIRED',
              pendingExpiresAt: null,
              updatedAt: deps.clock.now(),
            })
            .where(eq(reservations.id, created.reservation.id));
          await writeActivityLog(db, {
            actorType: 'SYSTEM',
            action: 'RESERVATION_EXPIRE',
            targetType: 'RESERVATION',
            targetId: created.reservation.id,
            targetSummary: created.reservation.reservationCode,
            details: `PayPal Create Order failed: ${err instanceof Error ? err.message : String(err)}`,
            status: 'FAILURE',
          });
          throw new DomainError(
            502,
            'PAYMENT_PROVIDER_ERROR',
            'Failed to initialize PayPal deposit checkout. Please try again.',
          );
        }
      }

      if (deps.notifications) {
        triggerOutboxImmediate(deps.notifications.outbox);
        deps.notifications.outbox.eventBus.emit({
          type: 'RESERVATION_CHANGED',
          branchId: created.branch.id,
          reservationId: created.reservation.id,
          changeType: 'CREATED',
          occurredAt: deps.clock.now().toISOString(),
        });
      }

      return {
        status: 201,
        body: {
          data: {
            reservationCode: created.reservation.reservationCode,
            status: 'CONFIRMED',
            depositStatus: 'NA',
            depositAmountUsd: 0,
            paymentExpiresAt: null,
            paypal: null,
          },
        },
      };
    },
  });

  return { status: result.status, body: result.body };
}
