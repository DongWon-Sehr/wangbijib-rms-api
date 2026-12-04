import { and, eq } from 'drizzle-orm';
import { DEPOSIT_MIN_PAX } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { reservations } from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import { runIdempotent } from '../../infra/http/idempotency.js';
import { issueManageToken, parseManageToken, verifyManageToken } from '../../infra/http/manage-token.js';
import { acquireAdvisoryLocks, slotLockKey } from '../../infra/lock/advisory-lock.js';
import type { BotProtectionPort } from '../../ports/bot-protection.port.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { assertAvailabilityPreconditions, toHHMM } from '../slots/policy.js';
import {
  findReservationByCode,
  findReservationWithBranchById,
  findUpcomingActiveReservationsByEmail,
} from './manage-repo.js';
import type {
  CancelManageResponse,
  LookupBody,
  ManageReservationDetail,
  PatchManageBody,
  PatchManageResponse,
} from './manage-schemas.js';
import { assertSlotBookable, normalizeGuestEmail, validateE164Phone } from './policy.js';
import { loadSingleSlotBookabilityData } from './repo.js';

const CANCEL_IDEMPOTENCY_SCOPE = 'POST:/api/v1/public/manage/:token/cancel';
const NEUTRAL_RESEND_MESSAGE =
  'If there are upcoming reservations for this email address, their management links have been sent to it.';

export interface ManageServiceDeps {
  db: Db;
  manageTokenSecret: string;
  bookingOrigin: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
}

function buildManageDetail(
  loaded: NonNullable<Awaited<ReturnType<typeof findReservationWithBranchById>>>,
  now: Date,
): ManageReservationDetail {
  const { reservation: r, branch: b, transferredToBranchNameI18n } = loaded;
  const modifyCutoffAt = new Date(r.reservedAt.getTime() - b.modifyCutoffMinutes * 60_000);
  const cancelCutoffAt = new Date(r.reservedAt.getTime() - b.cancelCutoffMinutes * 60_000);
  const isConfirmed = r.status === 'CONFIRMED';

  return {
    reservationCode: r.reservationCode,
    version: r.version,
    branch: {
      id: b.id,
      slug: b.slug,
      nameI18n: b.nameI18n,
      address: b.address,
      googleMapLink: b.googleMapLink,
      maxPax: b.maxPax,
      bookingCutoffHours: b.bookingCutoffHours,
      modifyCutoffMinutes: b.modifyCutoffMinutes,
      cancelCutoffMinutes: b.cancelCutoffMinutes,
      maxAdvanceDays: b.maxAdvanceDays,
    },
    reservedDate: r.reservedDate,
    slotTime: toHHMM(r.slotTime),
    pax: r.pax,
    guestName: r.guestName,
    guestEmail: r.guestEmail,
    guestPhone: r.guestPhone,
    notes: r.notes,
    locale: r.locale,
    status: r.status,
    depositStatus: r.depositStatus,
    totalAuthorizedAmountUsd: 0,
    depositExpiresAt: null,
    payments: [],
    cancellationPreview: null,
    transferredTo: transferredToBranchNameI18n ? { branchNameI18n: transferredToBranchNameI18n } : null,
    canModify: isConfirmed && now.getTime() <= modifyCutoffAt.getTime(),
    canCancel: isConfirmed && now.getTime() <= cancelCutoffAt.getTime(),
    modifyCutoffAt: modifyCutoffAt.toISOString(),
    cancelCutoffAt: cancelCutoffAt.toISOString(),
  };
}

function invalidManageTokenError() {
  return new NotFoundError('Invalid or expired management link.', 'INVALID_MANAGE_TOKEN');
}

export async function getManageReservation(
  deps: ManageServiceDeps,
  token: string,
): Promise<ManageReservationDetail> {
  const parsed = parseManageToken(token);
  if (!parsed) throw invalidManageTokenError();

  const loaded = await findReservationWithBranchById(deps.db, parsed.reservationId);
  if (
    !loaded ||
    !verifyManageToken(
      deps.manageTokenSecret,
      token,
      loaded.reservation.id,
      loaded.reservation.manageTokenVersion,
    )
  ) {
    throw invalidManageTokenError();
  }

  return buildManageDetail(loaded, deps.clock.now());
}

export async function patchManageReservation(
  deps: ManageServiceDeps,
  token: string,
  body: PatchManageBody,
): Promise<PatchManageResponse['data']> {
  const parsed = parseManageToken(token);
  if (!parsed) throw invalidManageTokenError();

  const now = deps.clock.now();
  const normalizedNewEmail = body.guestEmail !== undefined ? normalizeGuestEmail(body.guestEmail) : undefined;

  return deps.db.transaction(async (tx) => {
    const loaded = await findReservationWithBranchById(tx, parsed.reservationId);
    if (
      !loaded ||
      !verifyManageToken(
        deps.manageTokenSecret,
        token,
        loaded.reservation.id,
        loaded.reservation.manageTokenVersion,
      )
    ) {
      throw invalidManageTokenError();
    }

    const { reservation: r, branch: b } = loaded;
    if (r.status !== 'CONFIRMED') {
      throw new ConflictError(
        'RESERVATION_NOT_MODIFIABLE',
        'Only confirmed reservations can be modified.',
      );
    }
    if (r.version !== body.version) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Reservation was modified by another request. Please reload and try again.',
      );
    }

    const nextDate = body.reservedDate ?? r.reservedDate;
    const nextSlotSec = body.slotTime ? `${body.slotTime}:00` : r.slotTime;
    const nextPax = body.pax ?? r.pax;
    const nextNotes =
      body.notes === undefined ? r.notes : body.notes?.trim() ? body.notes.trim() : null;
    const emailChanged = normalizedNewEmail !== undefined && normalizedNewEmail !== r.guestEmail;
    const slotChanged = nextDate !== r.reservedDate || nextSlotSec !== r.slotTime;
    const nonEmailChanged = slotChanged || nextPax !== r.pax || nextNotes !== r.notes;

    // reservation-api.md 4.6: email-only edit is allowed until visit time; other edits enforce modifyCutoffMinutes.
    if (nonEmailChanged) {
      const modifyCutoffAt = r.reservedAt.getTime() - b.modifyCutoffMinutes * 60_000;
      if (now.getTime() > modifyCutoffAt) {
        throw new ConflictError(
          'CUTOFF_EXCEEDED',
          `Modifications must be made at least ${b.modifyCutoffMinutes} minutes before the visit time.`,
        );
      }
    } else if (emailChanged && now.getTime() >= r.reservedAt.getTime()) {
      throw new ConflictError('CUTOFF_EXCEEDED', 'Past reservations cannot be modified.');
    }

    // shortcut: 9+ pax reauthorization (INCREMENTAL) flow is implemented in stage 4.
    if (nextPax >= DEPOSIT_MIN_PAX) {
      throw new DomainError(
        501,
        'NOT_IMPLEMENTED',
        'Increasing party size to 9+ guests requiring a deposit is not enabled yet.',
      );
    }

    if (slotChanged || nextPax !== r.pax) {
      assertAvailabilityPreconditions({
        now,
        branchSlug: b.slug,
        date: nextDate,
        pax: nextPax,
        branch: b,
      });
    }

    if (slotChanged) {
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

    const nextTokenVersion = emailChanged ? r.manageTokenVersion + 1 : r.manageTokenVersion;
    const [updated] = await tx
      .update(reservations)
      .set({
        reservedDate: nextDate,
        slotTime: nextSlotSec,
        pax: nextPax,
        notes: nextNotes,
        guestEmail: emailChanged ? normalizedNewEmail : r.guestEmail,
        manageTokenVersion: nextTokenVersion,
        version: r.version + 1,
        updatedAt: now,
      })
      .where(and(eq(reservations.id, r.id), eq(reservations.version, body.version)))
      .returning();

    if (!updated) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Reservation was modified by another request. Please reload and try again.',
      );
    }

    const detail = buildManageDetail(
      { reservation: updated, branch: b, transferredToBranchNameI18n: loaded.transferredToBranchNameI18n },
      now,
    );
    const newManageToken = emailChanged
      ? issueManageToken(deps.manageTokenSecret, updated.id, updated.manageTokenVersion)
      : null;

    return {
      ...detail,
      requiresAdditionalDeposit: false,
      manageToken: newManageToken,
    };
  });
}

export async function cancelManageReservation(
  deps: ManageServiceDeps,
  token: string,
  idempotencyKey: string,
  reason?: string,
): Promise<CancelManageResponse> {
  const parsed = parseManageToken(token);
  if (!parsed) throw invalidManageTokenError();

  const now = deps.clock.now();
  const normalizedReason = reason?.trim() ? reason.trim() : null;

  const result = await runIdempotent<CancelManageResponse>({
    db: deps.db,
    key: idempotencyKey,
    scope: `${CANCEL_IDEMPOTENCY_SCOPE}:${parsed.reservationId}`,
    payload: { reservationId: parsed.reservationId, reason: normalizedReason },
    now,
    run: async () => {
      const cancelled = await deps.db.transaction(async (tx) => {
        const loaded = await findReservationWithBranchById(tx, parsed.reservationId);
        if (
          !loaded ||
          !verifyManageToken(
            deps.manageTokenSecret,
            token,
            loaded.reservation.id,
            loaded.reservation.manageTokenVersion,
          )
        ) {
          throw invalidManageTokenError();
        }

        const { reservation: r, branch: b } = loaded;
        if (r.status === 'CANCELLED') {
          throw new ConflictError('ALREADY_CANCELLED', 'This reservation is already cancelled.');
        }
        if (r.status !== 'CONFIRMED') {
          throw new ConflictError(
            'RESERVATION_NOT_CANCELLABLE',
            'Only confirmed reservations can be cancelled.',
          );
        }

        const cancelCutoffAt = r.reservedAt.getTime() - b.cancelCutoffMinutes * 60_000;
        if (now.getTime() > cancelCutoffAt) {
          throw new ConflictError(
            'CUTOFF_EXCEEDED',
            `Cancellations must be made at least ${b.cancelCutoffMinutes} minute(s) before the visit time.`,
          );
        }

        // shortcut: PayPal deposit cancellation penalty (Void/Capture outbox) is implemented in stage 4.
        if (r.depositStatus === 'AUTHORIZED') {
          throw new DomainError(
            501,
            'NOT_IMPLEMENTED',
            'Deposit cancellation processing is not enabled yet.',
          );
        }

        const [updated] = await tx
          .update(reservations)
          .set({
            status: 'CANCELLED',
            cancelReason: normalizedReason,
            cancelledAt: now,
            version: r.version + 1,
            updatedAt: now,
          })
          .where(and(eq(reservations.id, r.id), eq(reservations.status, 'CONFIRMED')))
          .returning();

        if (!updated) {
          throw new ConflictError('ALREADY_CANCELLED', 'This reservation is already cancelled.');
        }
        return updated;
      });

      return {
        status: 200,
        body: {
          data: {
            reservationCode: cancelled.reservationCode,
            status: 'CANCELLED',
            depositStatus: cancelled.depositStatus,
            penaltyRate: 0,
            capturedAmountUsd: 0,
            releasedAmountUsd: 0,
            depositProcessing: 'COMPLETED',
            cancelledAt: (cancelled.cancelledAt ?? now).toISOString(),
          },
        },
      };
    },
  });

  return result.body;
}

export async function resendManageLinks(
  deps: ManageServiceDeps,
  input: { guestEmail: string; turnstileToken: string; remoteIp?: string; withinCooldown: boolean },
): Promise<{ message: string; matchedCount: number }> {
  const verified = await deps.botProtection.verify(input.turnstileToken, input.remoteIp);
  if (!verified.ok) {
    throw new ValidationError(
      'Bot verification failed.',
      verified.errorCodes ? { errorCodes: verified.errorCodes } : undefined,
      'TURNSTILE_FAILED',
    );
  }

  if (input.withinCooldown) {
    return { message: NEUTRAL_RESEND_MESSAGE, matchedCount: 0 };
  }

  const normalizedEmail = normalizeGuestEmail(input.guestEmail);
  const upcoming = await findUpcomingActiveReservationsByEmail(
    deps.db,
    normalizedEmail,
    deps.clock.now(),
  );

  // shortcut: MANAGE_LINK_RESEND email outbox dispatch is wired in stage 3; token versions remain unchanged.
  return { message: NEUTRAL_RESEND_MESSAGE, matchedCount: upcoming.length };
}

export async function lookupManageReservation(
  deps: ManageServiceDeps,
  body: LookupBody,
  remoteIp?: string,
): Promise<{ manageToken: string; manageUrl: string }> {
  const hasEmail = Boolean(body.guestEmail);
  const hasPhone = Boolean(body.guestPhone);
  if (hasEmail === hasPhone) {
    throw new ValidationError(
      'Provide exactly one of guestEmail or guestPhone.',
      { field: 'guestEmail' },
    );
  }

  const normalizedEmail = body.guestEmail ? normalizeGuestEmail(body.guestEmail) : undefined;
  const normalizedPhone = body.guestPhone ? validateE164Phone(body.guestPhone) : undefined;
  const normalizedCode = body.reservationCode.trim().toUpperCase();

  const verified = await deps.botProtection.verify(body.turnstileToken, remoteIp);
  if (!verified.ok) {
    throw new ValidationError(
      'Bot verification failed.',
      verified.errorCodes ? { errorCodes: verified.errorCodes } : undefined,
      'TURNSTILE_FAILED',
    );
  }

  const row = await findReservationByCode(deps.db, normalizedCode);
  const matched =
    row !== null &&
    ((normalizedEmail !== undefined && row.guestEmail.toLowerCase() === normalizedEmail) ||
      (normalizedPhone !== undefined && row.guestPhone === normalizedPhone));

  if (!matched) {
    throw new NotFoundError(
      'No reservation matched the provided details.',
      'RESERVATION_LOOKUP_FAILED',
    );
  }

  const manageToken = issueManageToken(deps.manageTokenSecret, row.id, row.manageTokenVersion);
  const base = deps.bookingOrigin.replace(/\/$/, '');
  return {
    manageToken,
    manageUrl: `${base}/r/${manageToken}`,
  };
}
