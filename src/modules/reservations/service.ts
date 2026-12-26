import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { PAYMENT_TTL_MS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { reservationPayments, reservations } from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import { runIdempotent } from '../../infra/http/idempotency.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { issuePendingToken, verifyPendingToken } from '../../infra/http/pending-token.js';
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
import { calcDepositUsd, savedCardHoldAt, savesCardFirst, type PaymentTestDeposit } from '../payments/policy.js';
import { checkout, pickCheckoutProvider } from '../payments/providers.js';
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
  appSecret: string;
  /** Same secret as the mail manage link, so manageToken opens the same /r/:token page. */
  manageTokenSecret: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  payment?: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
  paymentTestDeposit?: PaymentTestDeposit;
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
  const resumeId = verifyPendingToken(deps.appSecret, body.resumePendingToken);
  // A provider that is switched off is refused before anything is held.
  if (body.paymentProvider) await pickCheckoutProvider(db, body.paymentProvider);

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
      policyAgreed: body.policyAgreed,
      policyVersion: body.policyVersion,
      resumePendingToken: body.resumePendingToken ?? null,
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

        // branch carries the shared booking_policy row, deposit tiers included; a pax in no tier (or a gap) pays nothing.
        const depositUsd = calcDepositUsd(body.pax, branch.depositTiers, guestEmail, deps.paymentTestDeposit);
        const requiresDeposit = depositUsd > 0;

        await acquireAdvisoryLocks(tx, [
          slotLockKey(branch.id, body.reservedDate, slotTimeSec),
          customerEmailLockKey(guestEmail),
          customerPhoneLockKey(guestPhone),
        ]);

        // Live hold named by resumePendingToken (reservation-api.md 4.3.1). Same branch and still deposit-sized:
        // update it in place, keeping its code and original TTL. Otherwise release it and create a new row.
        const [held] = resumeId
          ? await tx
              .select()
              .from(reservations)
              .where(
                and(
                  eq(reservations.id, resumeId),
                  eq(reservations.status, 'PENDING_PAYMENT'),
                  gt(reservations.pendingExpiresAt, now),
                ),
              )
              .for('update')
              .limit(1)
          : [];
        const reuse = held && requiresDeposit && held.branchId === branch.id ? held : null;
        const pendingExpiresAt = reuse
          ? reuse.pendingExpiresAt
          : requiresDeposit
            ? new Date(now.getTime() + PAYMENT_TTL_MS)
            : null;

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

        const pendingIds = new Set(
          activeCustomerReservations
            .filter((r) => r.status === 'PENDING_PAYMENT' && r.id !== reuse?.id)
            .map((r) => r.id),
        );
        if (held && !reuse) pendingIds.add(held.id);
        if (pendingIds.size) {
          await expirePendingReservations(tx, [...pendingIds], now);
        }

        const slotData = await loadSingleSlotBookabilityData(
          tx,
          branch.id,
          body.reservedDate,
          slotTimeSec,
          now,
          reuse?.id,
        );
        assertSlotBookable({
          now,
          branchSlug: branch.slug,
          reservedDate: body.reservedDate,
          slotTime: slotTimeSec,
          bookingCutoffHours: branch.bookingCutoffHours,
          ...slotData,
        });

        if (reuse) {
          const [row] = await tx
            .update(reservations)
            .set({
              reservedDate: body.reservedDate,
              slotTime: slotTimeSec, // reserved_at follows via trg_reservations_sync_reserved_at
              pax: body.pax,
              guestName,
              guestEmail,
              guestPhone,
              guestCountryCode,
              notes,
              promoText: branch.promoTextI18n?.en || null,
              depositAmount: depositUsd.toFixed(2),
              policyVersion: body.policyVersion,
              policyAgreedAt: now,
              version: sql`${reservations.version} + 1`,
              updatedAt: now,
            })
            .where(eq(reservations.id, reuse.id))
            .returning();
          return { reservation: row!, branch, requiresDeposit, depositUsd, pendingExpiresAt, reused: true };
        }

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
              notes,
              promoText: branch.promoTextI18n?.en || null,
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
            // Deposit bookings are logged on PayPal authorization (payments/service.ts), when they become CONFIRMED.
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
                  telegramTitle: '신규 예약',
                });
              }
            }
            return { reservation: row, branch, requiresDeposit, depositUsd, pendingExpiresAt, reused: false };
          }
        }
        throw new Error('Failed to generate unique reservation code');
      });

      if (created.requiresDeposit) {
        if (!deps.payment) {
          throw new DomainError(502, 'PAYMENT_PROVIDER_ERROR', 'Payment provider is not configured.');
        }
        try {
          const reservationId = created.reservation.id;
          const provider = await pickCheckoutProvider(db, body.paymentProvider);
          if (!provider) throw new DomainError(502, 'PAYMENT_PROVIDER_ERROR', 'No payment provider is enabled.');
          // Stripe holds last days: a visit further out saves the card now and is held later (policy 3.6).
          const saveCardOnly = savesCardFirst(provider, created.reservation.reservedDate, now);
          let order: { orderId: string; clientSecret?: string } | null = null;
          if (created.reused) {
            const [current] = await db
              .select()
              .from(reservationPayments)
              .where(
                and(
                  eq(reservationPayments.reservationId, reservationId),
                  eq(reservationPayments.paymentKind, 'INITIAL'),
                  eq(reservationPayments.status, 'CREATED'),
                ),
              )
              .orderBy(desc(reservationPayments.createdAt))
              .limit(1);
            // A Stripe hold is not reused: its client secret is never stored, so a resume opens a new one.
            if (current?.orderId && current.provider === 'paypal' && provider === 'paypal' && Number(current.authorizedAmount) === created.depositUsd) {
              order = { orderId: current.orderId };
            }
          }
          if (!order) {
            const opened = await deps.payment.createOrder({
              provider,
              amountUsd: created.depositUsd,
              referenceId: created.reservation.reservationCode,
              description: `Wangbijib ${created.branch.nameI18n.en} Deposit (${body.pax} guests)`,
              // PayPal-Request-Id must change per replacement order or PayPal returns the old order.
              requestId: created.reused
                ? `order:${reservationId}:v${created.reservation.version}`
                : `order:${reservationId}`,
              payerCountryCode: guestCountryCode,
              saveCardOnly,
            });
            await db.transaction(async (tx) => {
              // Replaced order is abandoned: an unauthorized AUTHORIZE order holds no money, and a late
              // approval is voided by the PAYMENT.AUTHORIZATION.CREATED webhook (status EXPIRED = late).
              await tx
                .update(reservationPayments)
                .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
                .where(
                  and(
                    eq(reservationPayments.reservationId, reservationId),
                    eq(reservationPayments.paymentKind, 'INITIAL'),
                    eq(reservationPayments.status, 'CREATED'),
                  ),
                );
              await tx.insert(reservationPayments).values({
                reservationId,
                provider,
                paymentKind: 'INITIAL',
                orderId: opened.orderId,
                authorizedAmount: created.depositUsd.toFixed(2),
                currency: 'USD',
                status: 'CREATED',
                pendingExpiresAt: created.pendingExpiresAt,
                rawPayload: opened.raw ?? null,
              });
            });
            order = opened;
          }
          return {
            status: 201,
            body: {
              data: {
                reservationCode: created.reservation.reservationCode,
                status: 'PENDING_PAYMENT',
                depositStatus: 'PENDING',
                depositAmountUsd: created.depositUsd,
                paymentExpiresAt: created.pendingExpiresAt!.toISOString(),
                ...checkout(
                  provider,
                  order,
                  created.depositUsd.toFixed(2),
                  saveCardOnly ? savedCardHoldAt(created.reservation.reservedDate) : null,
                ),
                pendingToken: issuePendingToken(deps.appSecret, reservationId),
                manageToken: null,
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
            details: `Create order failed: ${err instanceof Error ? err.message : String(err)}`,
            status: 'FAILURE',
          });
          throw new DomainError(
            502,
            'PAYMENT_PROVIDER_ERROR',
            'Failed to initialize deposit checkout. Please try again.',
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
            stripe: null,
            pendingToken: null,
            manageToken: issueManageToken(
              deps.manageTokenSecret,
              created.reservation.id,
              created.reservation.manageTokenVersion,
            ),
          },
        },
      };
    },
  });

  return { status: result.status, body: result.body };
}

// 4.3.2 POST /public/reservations/:code/release: guest left checkout, free the seat now (same transition as TTL expiry).
// A PENDING_PAYMENT row never has an authorization (authorize confirms atomically), so there is nothing to void:
// CREATED orders are abandoned, and a late approval is voided by the PAYMENT.AUTHORIZATION.CREATED webhook.
export async function releasePendingReservation(
  deps: Pick<CreatePublicReservationDeps, 'db' | 'appSecret' | 'clock' | 'notifications'>,
  input: { reservationCode: string; pendingToken: string },
): Promise<void> {
  const { db } = deps;
  const reservationId = verifyPendingToken(deps.appSecret, input.pendingToken);
  const match = reservationId
    ? and(eq(reservations.id, reservationId), eq(reservations.reservationCode, input.reservationCode))
    : null;
  if (!match) throw new NotFoundError('Reservation not found.', 'INVALID_PENDING_TOKEN');

  const now = deps.clock.now();
  const released = await db.transaction(async (tx) => {
    const [r] = await tx
      .update(reservations)
      .set({
        status: 'EXPIRED',
        depositStatus: 'EXPIRED',
        pendingExpiresAt: null,
        version: sql`${reservations.version} + 1`,
        updatedAt: now,
      })
      .where(and(match, eq(reservations.status, 'PENDING_PAYMENT')))
      .returning();
    if (!r) return null;
    await tx
      .update(reservationPayments)
      .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
      .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.status, 'CREATED')));
    await writeActivityLog(tx, {
      actorType: 'GUEST',
      action: 'RESERVATION_EXPIRE',
      targetType: 'RESERVATION',
      targetId: r.id,
      targetSummary: r.reservationCode,
      details: 'Pending hold released by guest (left checkout)',
    });
    return r;
  });

  if (!released) {
    const [cur] = await db.select({ status: reservations.status }).from(reservations).where(match).limit(1);
    if (!cur) throw new NotFoundError('Reservation not found.', 'INVALID_PENDING_TOKEN');
    if (cur.status === 'EXPIRED') return;
    throw new ConflictError(
      'RESERVATION_ALREADY_CONFIRMED',
      'This reservation is already confirmed and cannot be released.',
    );
  }

  // Same event as TTL expiry (payments/jobs.ts) so consoles refresh seat counts.
  deps.notifications?.outbox.eventBus.emit({
    type: 'RESERVATION_CHANGED',
    branchId: released.branchId,
    reservationId: released.id,
    changeType: 'CANCELLED',
    occurredAt: now.toISOString(),
  });
}
