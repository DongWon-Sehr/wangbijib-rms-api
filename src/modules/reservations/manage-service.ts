import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { isVisitDone, PAYMENT_TTL_MS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { reservationPayments, reservations } from '../../infra/db/schema/index.js';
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
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { defaultDepositAction, enqueueDepositAction } from '../payments/deposit-actions.js';
import { checkout, listEnabledProviders, PAYPAL_MAX_ADVANCE_DAYS, pickCheckoutProvider } from '../payments/providers.js';
import { cancelUnsentDepositMails, enqueueOutboxJob, processOutboxBatch, triggerOutboxImmediate } from '../notifications/outbox.js';
import {
  enqueueReservationEventNotifications,
  loadSystemTemplate,
  resendUnsentDepositRequest,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import { autoCancelsWhenUnpaid } from '../payments/jobs.js';
import { brandLogoUrl, formatDateEn, formatTime12, renderSystemEmail } from '../notifications/templates.js';
import {
  calcCancelPenaltyRate,
  calcDepositUsd,
  DEPOSIT_REQUEST_MIN_LEAD_MS,
  diffCalendarDays,
  type PaymentTestDeposit,
  owedDepositDeadline, savedCardHoldAt, openPaxIncrease, STAFF_PAX_REQUEST,
  savesCardFirst,
} from '../payments/policy.js';
import {
  addDaysYmd,
  assertAvailabilityPreconditions,
  formatKstDate,
  kstDateTimeToUtc,
  toHHMM,
} from '../slots/policy.js';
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
  ReauthorizationReason,
} from './manage-schemas.js';
import { assertSlotBookable, normalizeGuestEmail, validateE164Phone } from './policy.js';
import { assertNoOtherActiveReservation, customerLockKeys, loadSingleSlotBookabilityData } from './repo.js';

const CANCEL_IDEMPOTENCY_SCOPE = 'POST:/api/v1/public/manage/:token/cancel';
const RESEND_SENT_MESSAGE = 'The management link has been sent to this email address.';
// Same error for "no such code/email" and "exists but not for guests" (past visit, NO_SHOW, EXPIRED): no existence hint.
const lookupNotFound = () => new NotFoundError('No reservation matched the provided details.', 'RESERVATION_LOOKUP_FAILED');

export interface ManageServiceDeps {
  db: Db;
  manageTokenSecret: string;
  bookingOrigin: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  payment?: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
  paymentTestDeposit?: PaymentTestDeposit;
}

type LoadedReservation = NonNullable<Awaited<ReturnType<typeof findReservationWithBranchById>>>;

const activeAuthorization = (payments: LoadedReservation['payments']) =>
  payments.find((p) => p.status === 'AUTHORIZED') ?? null;

// Stripe card saved at booking and still waiting for its hold (payment-and-deposit-policy.md 3.6).
const savedCardPayment = (payments: LoadedReservation['payments']) =>
  activeAuthorization(payments) ? null : (payments.find((p) => p.status === 'CARD_SAVED') ?? null);

// Deposit owed but not held: a refused saved-card hold, or a requested deposit (DEPOSIT_PENDING) never paid. Paid from the manage page
// before its deadline (owedDepositDeadline), else auto-cancelled (payment-and-deposit-policy.md 3.6).
const awaitsDeposit = (depositStatus: string) => depositStatus === 'AUTH_FAILED' || depositStatus === 'DEPOSIT_PENDING';
// A requested deposit can be paid online only until the deadline; after it (or with no mail sent) staff call the guest.
const canPayOwedDeposit = (r: { depositStatus: string; depositDueAt: Date | null; reservedDate: string }, now: Date) =>
  r.depositStatus === 'AUTH_FAILED' || (r.depositStatus === 'DEPOSIT_PENDING' && now < owedDepositDeadline(r));

const reservationSummary = (r: { reservationCode: string; guestName: string; pax: number }) =>
  `${r.reservationCode} / ${r.guestName} (${r.pax})`;

// cancelsIfUnpaid: autoCancelsWhenUnpaid (an open staff request on an owed deposit tells the guest it auto-cancels only then).
function buildManageDetail(loaded: LoadedReservation, now: Date, cancelsIfUnpaid: boolean): ManageReservationDetail {
  const { reservation: r, branch: b, transferredToBranchNameI18n, payments } = loaded;
  const modifyCutoffAt = new Date(r.reservedAt.getTime() - b.modifyCutoffMinutes * 60_000);
  const cancelCutoffAt = new Date(r.reservedAt.getTime() - b.cancelCutoffMinutes * 60_000);
  const isConfirmed = r.status === 'CONFIRMED';
  const active = activeAuthorization(payments);
  const savedCard = isConfirmed ? savedCardPayment(payments) : null;
  const totalAuthorizedAmountUsd = active ? Number(active.authorizedAmount) : 0;
  const todayKst = formatKstDate(now);
  const daysUntilVisit = diffCalendarDays(r.reservedDate, todayKst);
  const penaltyRate = calcCancelPenaltyRate(r.reservedDate, todayKst);
  const penaltyAmountUsd = Number(((totalAuthorizedAmountUsd * penaltyRate) / 100).toFixed(2));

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
    promoText: r.promoText,
    status: r.status,
    depositStatus: r.depositStatus,
    totalAuthorizedAmountUsd,
    depositAmountUsd: Number(r.depositAmount),
    depositExpiresAt: active?.expiresAt ? active.expiresAt.toISOString() : null,
    depositHoldAt: savedCard ? savedCardHoldAt(r.reservedDate).toISOString() : null,
    depositRetryDeadline:
      isConfirmed && canPayOwedDeposit(r, now) ? owedDepositDeadline(r).toISOString() : null,
    depositHoldAmountUsd: savedCard ? Number(savedCard.authorizedAmount) : null,
    staffPaxRequest: (() => {
      const req = openPaxIncrease(loaded.openIncrements, r, now, true);
      return req && { pax: req.pax, newDepositAmountUsd: req.depositAmountUsd, expiresAt: req.expiresAt, cancelsIfUnpaid };
    })(),
    payments: payments.map((p) => ({
      id: p.id,
      paymentKind: p.paymentKind,
      currency: p.currency,
      authorizedAmountUsd: Number(p.authorizedAmount),
      capturedAmountUsd: p.capturedAmount != null ? Number(p.capturedAmount) : null,
      status: p.status,
      expiresAt: p.expiresAt ? p.expiresAt.toISOString() : null,
    })),
    cancellationPreview:
      isConfirmed && r.depositStatus === 'AUTHORIZED' && active
        ? {
            tier:
              daysUntilVisit >= 3 ? 'D3_OR_EARLIER' : daysUntilVisit === 2 ? 'D2' : daysUntilVisit === 1 ? 'D1' : 'SAME_DAY',
            penaltyRate,
            penaltyAmountUsd,
            releaseAmountUsd: Number((totalAuthorizedAmountUsd - penaltyAmountUsd).toFixed(2)),
          }
        : null,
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

  return buildManageDetail(loaded, deps.clock.now(), await autoCancelsWhenUnpaid(deps.db, loaded.reservation.id));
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

  const outcome = await deps.db.transaction(async (tx) => {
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
    const dateChanged = nextDate !== r.reservedDate;
    const slotChanged = dateChanged || nextSlotSec !== r.slotTime;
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

    // payment-and-deposit-policy.md 3.4 / 4.2 / 5: deposit reauthorization (replacement) decision.
    const active = activeAuthorization(loaded.payments);
    // A saved card needs no new checkout: its hold is placed later for whatever the deposit is then.
    const savedCard = savedCardPayment(loaded.payments);
    const currentAuthorizedUsd = active ? Number(active.authorizedAmount) : savedCard ? Number(savedCard.authorizedAmount) : 0;
    // Pax-change deposit rule (payment-and-deposit-policy.md 3.4.0): current tiers, compared by amount (tiers may have gaps
    // or dip). Not retroactive: an unchanged party keeps its stored deposit even if the tiers changed since.
    // Paying the size staff asked for charges the amount that was mailed (stored on the request), not a recalculation (3.4.1).
    const staffAsk = openPaxIncrease(loaded.openIncrements, r, now, true);
    const tierDepositUsd =
      nextPax === r.pax
        ? Number(r.depositAmount)
        : staffAsk?.pax === nextPax
          ? staffAsk.depositAmountUsd
          : calcDepositUsd(nextPax, b.depositTiers, r.guestEmail, deps.paymentTestDeposit);
    const heldOrOwedUsd = active || savedCard ? currentAuthorizedUsd : Number(r.depositAmount);
    // More guests: never below what is held or owed. Fewer: a held deposit stays; an unpaid one drops to the new tier (or away).
    const nextDepositUsd =
      nextPax > r.pax
        ? Math.max(tierDepositUsd, heldOrOwedUsd)
        : nextPax < r.pax && !active && !savedCard
          ? Math.min(tierDepositUsd, heldOrOwedUsd)
          : heldOrOwedUsd;
    // A change that makes the deposit bigger (no deposit -> deposit, or a higher tier amount) needs a payment, so it is refused
    // from 2 hours before the visit, as in the console (payment-and-deposit-policy.md 3.6, owner 2026.12.18).
    if (
      nextPax > r.pax && // a smaller party never asks for a deposit
      tierDepositUsd > heldOrOwedUsd &&
      kstDateTimeToUtc(nextDate, nextSlotSec).getTime() - now.getTime() < DEPOSIT_REQUEST_MIN_LEAD_MS
    ) {
      throw new DomainError(422, 'DEPOSIT_REQUEST_TOO_LATE', 'Changes that need an additional deposit must be made at least 2 hours before the visit. Please contact the restaurant.');
    }
    if (dateChanged && active && diffCalendarDays(r.reservedDate, formatKstDate(now)) <= 2) {
      throw new ConflictError(
        'MODIFY_RESTRICTED_PENALTY_WINDOW',
        'Date changes are not available within 2 days of a visit with a deposit hold. Please contact the restaurant.',
      );
    }
    const paxReauth = !savedCard && nextPax > r.pax && tierDepositUsd > currentAuthorizedUsd;
    // The hold must outlive the no-show window: the (newDate + 2d) auto-void (04:00 KST margin) runs before expiry.
    const dateReauth =
      dateChanged &&
      active?.expiresAt != null &&
      kstDateTimeToUtc(addDaysYmd(nextDate, 2), '04:00') > active.expiresAt;
    // The hold on the saved card was refused: any request from the manage page opens a new checkout (policy 3.6),
    // except a smaller party, which applies at once with the owed amount lowered (3.4.0: a decrease never asks for payment).
    const retryDeposit = canPayOwedDeposit(r, now) && !active && nextDepositUsd > 0 && nextPax >= r.pax;
    // Down to a party that needs no deposit (below the deposit threshold): nothing is owed any more, so no auto-cancel either.
    const depositDropped = awaitsDeposit(r.depositStatus) && !active && nextDepositUsd === 0;
    // Staff asked for a bigger party on an unpaid deposit: only that size and amount can be paid until its deadline (3.4.1).
    if (retryDeposit && staffAsk && nextPax < staffAsk.pax) {
      throw new ConflictError(
        'STAFF_PAX_REQUEST_OPEN',
        `The restaurant has asked to change your party size to ${staffAsk.pax} guests. Please pay the deposit for ${staffAsk.pax} guests.`,
      );
    }
    const reauthorizationReason: ReauthorizationReason | null = retryDeposit
      ? 'DEPOSIT_RETRY'
      : paxReauth && dateReauth
        ? 'BOTH'
        : paxReauth
          ? 'PAX_INCREASE'
          : dateReauth
            ? 'DATE_EXPIRY'
            : null;
    // A deposit paid on the old Squarespace site is not a hold here: a change that needs a new authorization would
    // charge a second full deposit, so the guest is sent to the restaurant instead (reservation-api.md 4.6).
    if (reauthorizationReason) {
      const [legacy] = await tx
        .select({ id: reservationPayments.id })
        .from(reservationPayments)
        .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.provider, 'legacy_squarespace')))
        .limit(1);
      if (legacy) {
        throw new ConflictError(
          'LEGACY_CHANGE_CONTACT_STORE',
          'This reservation was booked on our previous website. Please contact the restaurant to change the party size or date.',
        );
      }
    }
    if (reauthorizationReason && emailChanged) {
      throw new ValidationError(
        'Please change your email separately from changes that require a new deposit authorization.',
        { field: 'guestEmail' },
      );
    }

    // The size staff asked for may be above the public cap (staff can overbook): paying it is not a public booking.
    if (slotChanged || (nextPax !== r.pax && staffAsk?.pax !== nextPax)) {
      assertAvailabilityPreconditions({
        now,
        branchSlug: b.slug,
        date: nextDate,
        pax: nextPax,
        // A booking that keeps its date stays changeable even if the window was shortened after it was made.
        branch: dateChanged ? b : { ...b, maxAdvanceDays: Math.max(b.maxAdvanceDays, diffCalendarDays(r.reservedDate, formatKstDate(now))) },
      });
    }
    // After the range check, so an out-of-window date move gets DATE_OUT_OF_RANGE first.
    // PayPal keeps a hold about 29 days and is never reauthorized: a new hold for a visit beyond the PayPal window
    // could lapse before the visit, so the guest is sent to the restaurant (payment-and-deposit-policy.md).
    if (
      reauthorizationReason &&
      diffCalendarDays(nextDate, formatKstDate(now)) > PAYPAL_MAX_ADVANCE_DAYS &&
      (await listEnabledProviders(tx)).includes('paypal')
    ) {
      throw new ConflictError(
        'DEPOSIT_CHANGE_CONTACT_STORE',
        "This change or deposit payment can't be completed online this far ahead of your visit. Please contact the restaurant by email.",
      );
    }

    // A new email that already has an upcoming reservation would give that guest two (one per guest).
    await acquireAdvisoryLocks(tx, [
      ...(slotChanged ? [slotLockKey(b.id, r.reservedDate, r.slotTime), slotLockKey(b.id, nextDate, nextSlotSec)] : []),
      ...(emailChanged ? customerLockKeys(normalizedNewEmail!, r.guestPhone) : []),
    ]);
    if (emailChanged) {
      await assertNoOtherActiveReservation(tx, { email: normalizedNewEmail!, phone: r.guestPhone }, now, r.id);
    }

    if (slotChanged) {

      const slotData = await loadSingleSlotBookabilityData(tx, b.id, nextDate, nextSlotSec, now);
      assertSlotBookable({
        now,
        branchSlug: b.slug,
        reservedDate: nextDate,
        slotTime: nextSlotSec,
        bookingCutoffHours: b.bookingCutoffHours,
        ...slotData,
      });
    }

    if (reauthorizationReason) {
      // Two-phase commit: the confirmed reservation is untouched until authorize-additional succeeds.
      return {
        kind: 'REAUTH' as const,
        reservation: r,
        branch: b,
        reauthorizationReason,
        currentAuthorizedUsd,
        newDepositAmountUsd: nextDepositUsd,
        pendingChanges: {
          reservedDate: nextDate,
          slotTime: toHHMM(nextSlotSec),
          pax: nextPax,
          notes: nextNotes,
        },
      };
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
        ...(savedCard ? { depositAmount: nextDepositUsd.toFixed(2) } : {}),
        ...(depositDropped ? { depositStatus: 'NA' as const, depositAmount: '0.00' } : {}),
        // Still owed after a smaller party: the guest now owes the new tier amount.
        ...(awaitsDeposit(r.depositStatus) && !active && nextDepositUsd > 0 ? { depositAmount: nextDepositUsd.toFixed(2) } : {}),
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

    // A smaller party lowered (or dropped) the owed deposit: an unsent payment-request mail with the old amount is dropped, no new mail.
    // Still owed and that mail never went out: the original request is sent with the new amount instead.
    if (awaitsDeposit(r.depositStatus) && !active && nextDepositUsd < Number(r.depositAmount)) {
      const closed = await cancelUnsentDepositMails(
        tx,
        r.id,
        nextDepositUsd === 0 ? 'Cancelled: deposit no longer required' : 'Cancelled: deposit amount changed',
        now,
      );
      if (deps.notifications && nextDepositUsd > 0) await resendUnsentDepositRequest(tx, deps.notifications, r.id, closed, now);
    }

    if (savedCard && nextDepositUsd !== Number(savedCard.authorizedAmount)) {
      await tx
        .update(reservationPayments)
        .set({ authorizedAmount: nextDepositUsd.toFixed(2), updatedAt: now })
        .where(and(eq(reservationPayments.id, savedCard.id), eq(reservationPayments.status, 'CARD_SAVED')));
    }

    if (emailChanged || nonEmailChanged) {
      // policy 3.4: any version change invalidates the guest's own pending replacement order. A staff request stays open: it ends
      // only on staff's replace, the guest's payment or its deadline (3.4.1), so a notes or email edit leaves it payable.
      await expirePendingReplacementOrders(tx, r.id, now, true);

      const changes: Record<string, { before: unknown; after: unknown }> = {};
      if (dateChanged) changes.reservedDate = { before: r.reservedDate, after: nextDate };
      if (nextSlotSec !== r.slotTime) {
        changes.slotTime = { before: toHHMM(r.slotTime), after: toHHMM(nextSlotSec) };
      }
      if (nextPax !== r.pax) changes.pax = { before: r.pax, after: nextPax };
      if (nextNotes !== r.notes) changes.notes = { before: r.notes, after: nextNotes };
      if (emailChanged) changes.guestEmail = { before: r.guestEmail, after: normalizedNewEmail };
      await writeActivityLog(tx, {
        actorType: 'GUEST',
        actorEmail: updated.guestEmail,
        actorName: updated.guestName,
        action: 'RESERVATION_UPDATE',
        targetType: 'RESERVATION',
        targetId: updated.id,
        targetSummary: reservationSummary(updated),
        changes,
        details: nonEmailChanged ? 'Guest self-service modification' : 'Guest self-service email change',
      });
    }

    if (deps.notifications && (emailChanged || nonEmailChanged)) {
      await enqueueReservationEventNotifications(tx, deps.notifications, {
        reservation: updated,
        branch: b,
        emailTemplate: emailChanged ? 'BOOKING_CONFIRMED' : 'BOOKING_MODIFIED',
        telegramTitle: '예약 변경',
        sendTelegram: nonEmailChanged,
        previous: r,
      });
    }

    const detail = buildManageDetail(
      {
        ...loaded,
        reservation: updated,
        payments: loaded.payments.map((p) => (p.id === savedCard?.id ? { ...p, authorizedAmount: nextDepositUsd.toFixed(2) } : p)),
      },
      now,
      await autoCancelsWhenUnpaid(tx, r.id),
    );
    const newManageToken = emailChanged
      ? issueManageToken(deps.manageTokenSecret, updated.id, updated.manageTokenVersion)
      : null;

    return {
      kind: 'APPLIED' as const,
      response: {
        ...detail,
        requiresAdditionalDeposit: false as const,
        manageToken: newManageToken,
      },
      updated,
      branch: b,
      emailChanged,
      nonEmailChanged,
    };
  });

  if (outcome.kind === 'REAUTH') return createReauthorizationOrder(deps, outcome, now, body.paymentProvider);

  if (deps.notifications && (outcome.emailChanged || outcome.nonEmailChanged)) {
    triggerOutboxImmediate(deps.notifications.outbox);
    deps.notifications.holdSavedCardsNow?.();
    deps.notifications.outbox.eventBus.emit({
      type: 'RESERVATION_CHANGED',
      branchId: outcome.branch.id,
      reservationId: outcome.updated.id,
      changeType: 'UPDATED',
      occurredAt: now.toISOString(),
    });
  }

  return outcome.response;
}

async function expirePendingReplacementOrders(tx: Pick<Db, 'update'>, reservationId: string, now: Date, keepStaffRequest = false) {
  await tx
    .update(reservationPayments)
    .set({ status: 'EXPIRED', updatedAt: now })
    .where(
      and(
        eq(reservationPayments.reservationId, reservationId),
        eq(reservationPayments.paymentKind, 'INCREMENTAL'),
        eq(reservationPayments.status, 'CREATED'),
        keepStaffRequest ? sql`coalesce(${reservationPayments.rawPayload}->>'requestedBy', '') <> ${STAFF_PAX_REQUEST}` : undefined,
      ),
    );
}

// reservation-api.md 4.6 Case B: create the INCREMENTAL replacement order outside the DB transaction.
async function createReauthorizationOrder(
  deps: ManageServiceDeps,
  plan: {
    reservation: LoadedReservation['reservation'];
    branch: LoadedReservation['branch'];
    reauthorizationReason: ReauthorizationReason;
    currentAuthorizedUsd: number;
    newDepositAmountUsd: number;
    pendingChanges: { reservedDate: string; slotTime: string; pax: number; notes: string | null };
  },
  now: Date,
  requested?: 'paypal' | 'stripe',
): Promise<PatchManageResponse['data']> {
  const { reservation: r, branch: b, newDepositAmountUsd } = plan;
  // No choice sent: stay with the provider that holds the current deposit, if it is still switched on.
  const [held] = await deps.db
    .select({ provider: reservationPayments.provider })
    .from(reservationPayments)
    .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.status, 'AUTHORIZED')))
    .limit(1);
  const same = held?.provider === 'paypal' || held?.provider === 'stripe' ? held.provider : undefined;
  const provider = await pickCheckoutProvider(deps.db, requested ?? same).catch((err) => {
    if (requested) throw err;
    return pickCheckoutProvider(deps.db);
  });
  if (!provider) throw new DomainError(502, 'PAYMENT_PROVIDER_ERROR', 'No payment provider is enabled.');
  if (!deps.payment) {
    throw new DomainError(502, 'PAYMENT_PROVIDER_ERROR', 'Payment provider is not configured.');
  }
  const saveCardOnly = savesCardFirst(provider, plan.pendingChanges.reservedDate, now);
  let order: Awaited<ReturnType<PaymentProviderPort['createOrder']>>;
  try {
    order = await deps.payment.createOrder({
      saveCardOnly,
      provider,
      amountUsd: newDepositAmountUsd,
      referenceId: r.reservationCode,
      description: `Wangbijib ${b.nameI18n.en} Deposit (${plan.pendingChanges.pax} guests)`,
      requestId: `order-inc:${r.id}:${randomUUID()}`,
      payerCountryCode: r.guestCountryCode,
    });
  } catch {
    throw new DomainError(
      502,
      'PAYMENT_PROVIDER_ERROR',
      'Failed to initialize deposit checkout. Please try again.',
    );
  }

  let paymentExpiresAt = new Date(now.getTime() + PAYMENT_TTL_MS);
  let staffRequest = false;
  await deps.db.transaction(async (tx) => {
    // policy 3.4: at most one pending replacement order per reservation (unique partial index).
    // Row lock serializes concurrent PATCHes so the later one replaces the earlier pending order.
    await tx.select({ id: reservations.id }).from(reservations).where(eq(reservations.id, r.id)).for('update');
    // Paying the size staff asked for keeps the request's own deadline (policy 3.4.1), however long the checkout is open.
    const open = await tx
      .select()
      .from(reservationPayments)
      .where(and(eq(reservationPayments.reservationId, r.id), eq(reservationPayments.paymentKind, 'INCREMENTAL'), eq(reservationPayments.status, 'CREATED')));
    const asked = openPaxIncrease(open, r, now, true);
    if (asked && asked.pax === plan.pendingChanges.pax) {
      paymentExpiresAt = new Date(asked.expiresAt);
      staffRequest = true;
    }
    await expirePendingReplacementOrders(tx, r.id, now);
    await tx.insert(reservationPayments).values({
      reservationId: r.id,
      provider,
      paymentKind: 'INCREMENTAL',
      orderId: order.orderId,
      authorizedAmount: newDepositAmountUsd.toFixed(2),
      currency: 'USD',
      status: 'CREATED',
      pendingChangesJson: plan.pendingChanges,
      baseVersion: r.version,
      pendingExpiresAt: paymentExpiresAt,
      rawPayload: staffRequest ? { ...(order.raw ?? {}), requestedBy: STAFF_PAX_REQUEST } : (order.raw ?? null),
    });
  });

  return {
    requiresAdditionalDeposit: true as const,
    reauthorizationReason: plan.reauthorizationReason,
    reservationCode: r.reservationCode,
    currentAuthorizedTotalUsd: plan.currentAuthorizedUsd,
    newDepositAmountUsd,
    paymentExpiresAt: paymentExpiresAt.toISOString(),
    pendingChanges: plan.pendingChanges,
    ...checkout(provider, order, newDepositAmountUsd.toFixed(2), saveCardOnly ? savedCardHoldAt(plan.pendingChanges.reservedDate) : null),
  };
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

        // payment-and-deposit-policy.md 4.1: KST calendar-day penalty on the single active hold.
        const active = r.depositStatus === 'AUTHORIZED' ? activeAuthorization(loaded.payments) : null;
        const authorizedUsd = active ? Number(active.authorizedAmount) : 0;
        const penaltyRate = active ? calcCancelPenaltyRate(r.reservedDate, formatKstDate(now)) : 0;
        const capturedAmountUsd = Number(((authorizedUsd * penaltyRate) / 100).toFixed(2));
        const releasedAmountUsd = Number((authorizedUsd - capturedAmountUsd).toFixed(2));

        const [updated] = await tx
          .update(reservations)
          .set({
            status: 'CANCELLED',
            cancelReason: normalizedReason,
            cancelledAt: now,
            transferRequestedAt: null,
            version: r.version + 1,
            updatedAt: now,
          })
          .where(and(eq(reservations.id, r.id), eq(reservations.status, 'CONFIRMED')))
          .returning();

        if (!updated) {
          throw new ConflictError('ALREADY_CANCELLED', 'This reservation is already cancelled.');
        }

        // Cancellation and the PayPal outbox job commit together; PayPal runs right after commit.
        if (active?.authorizationId) {
          await expirePendingReplacementOrders(tx, r.id, now);
          // BOOKING_CANCELLED has no deposit result: DEPOSIT_VOIDED / DEPOSIT_CAPTURED follow the provider's success.
          await enqueueDepositAction(tx, {
            reservationId: r.id,
            branchId: r.branchId,
            payment: active,
            action: defaultDepositAction(penaltyRate),
            captureReason: penaltyRate === 50 ? 'LATE_CANCEL_50' : 'LATE_CANCEL_100',
            notifyOnVoid: 'DEPOSIT_VOIDED',
            now,
          });
        }

        await writeActivityLog(tx, {
          actorType: 'GUEST',
          actorEmail: updated.guestEmail,
          actorName: updated.guestName,
          action: 'RESERVATION_CANCEL',
          targetType: 'RESERVATION',
          targetId: updated.id,
          targetSummary: reservationSummary(updated),
          changes: {
            status: { before: r.status, after: 'CANCELLED' },
            ...(active ? { deposit: { penaltyRate, capturedAmountUsd, releasedAmountUsd } } : {}),
          },
          details: normalizedReason ?? 'Guest self-service cancellation',
        });
        if (deps.notifications) {
          await enqueueReservationEventNotifications(tx, deps.notifications, {
            reservation: updated,
            branch: b,
            emailTemplate: 'BOOKING_CANCELLED',
            telegramTitle: '예약 취소',
            penaltyRate,
            penaltyAmountUsd: capturedAmountUsd,
            releaseAmountUsd: releasedAmountUsd,
          });
        }
        return {
          updated,
          branch: b,
          paymentId: active?.authorizationId ? active.id : null,
          penaltyRate,
          capturedAmountUsd,
          releasedAmountUsd,
        };
      });

      // Run PayPal right after commit (the batch may also send the queued cancellation mail).
      // Customer always gets 200; a failed PayPal call stays queued for process-outbox (RETRYING).
      let depositStatus = cancelled.updated.depositStatus;
      let depositProcessing: 'COMPLETED' | 'RETRYING' = 'COMPLETED';
      if (cancelled.paymentId) {
        if (deps.notifications) {
          await processOutboxBatch(deps.notifications.outbox, 10, { reservationId: cancelled.updated.id }).catch(() => undefined);
        }
        const [after] = await deps.db
          .select({ payStatus: reservationPayments.status, depositStatus: reservations.depositStatus })
          .from(reservationPayments)
          .innerJoin(reservations, eq(reservations.id, reservationPayments.reservationId))
          .where(eq(reservationPayments.id, cancelled.paymentId))
          .limit(1);
        depositStatus = after?.depositStatus ?? depositStatus;
        depositProcessing =
          after && ['VOIDED', 'CAPTURED', 'CAPTURE_DECLINED'].includes(after.payStatus) ? 'COMPLETED' : 'RETRYING';
      }

      if (deps.notifications) {
        triggerOutboxImmediate(deps.notifications.outbox);
        deps.notifications.outbox.eventBus.emit({
          type: 'RESERVATION_CHANGED',
          branchId: cancelled.branch.id,
          reservationId: cancelled.updated.id,
          changeType: 'CANCELLED',
          occurredAt: now.toISOString(),
        });
      }

      return {
        status: 200,
        body: {
          data: {
            reservationCode: cancelled.updated.reservationCode,
            status: 'CANCELLED',
            depositStatus,
            penaltyRate: cancelled.penaltyRate,
            capturedAmountUsd: cancelled.capturedAmountUsd,
            releasedAmountUsd: cancelled.releasedAmountUsd,
            depositProcessing,
            cancelledAt: (cancelled.updated.cancelledAt ?? now).toISOString(),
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

  const normalizedEmail = normalizeGuestEmail(input.guestEmail);
  const upcoming = await findUpcomingActiveReservationsByEmail(
    deps.db,
    normalizedEmail,
    deps.clock.now(),
  );
  // Only CONFIRMED before visit + 10 min; the guest is told there is none (user decision 2026.12.15).
  if (upcoming.length === 0) throw lookupNotFound();
  // A repeat within the cooldown already got the mail: same success, no second mail.
  if (input.withinCooldown) return { message: RESEND_SENT_MESSAGE, matchedCount: upcoming.length };

  if (deps.notifications) {
    // One upcoming reservation per guest (public + admin create rule).
    const first = upcoming[0]!;
    const base = deps.bookingOrigin.replace(/\/$/, '');
    const template = await loadSystemTemplate(deps.db, 'MANAGE_LINK_RESEND');
    const rendered = template && renderSystemEmail('MANAGE_LINK_RESEND', {
      customerName: first.guestName,
      pax: first.pax,
      reservationCode: first.reservationCode,
      reservationDate: formatDateEn(first.reservedDate),
      reservationTime: formatTime12(toHHMM(first.slotTime)),
      branchNameEn: first.branchNameEn,
      branchAddress: first.branchAddress,
      branchGoogleLink: first.branchGoogleLink,
      promo: first.promoText,
      depositAmountUsd: Number(first.depositAmount),
      depositStatus: first.depositStatus,
      notes: first.notes,
      manageUrl: `${base}/r/${issueManageToken(deps.manageTokenSecret, first.id, first.manageTokenVersion)}`,
      logoUrl: brandLogoUrl(),
      bookingUrl: base,
    }, template);
    if (rendered) {
      await enqueueOutboxJob(deps.db, {
        jobType: 'EMAIL_SEND',
        reservationId: first.id,
        payload: {
          to: normalizedEmail,
          subject: rendered.subject,
          html: rendered.html,
          systemTemplateCode: 'MANAGE_LINK_RESEND',
          tags: ['MANAGE_LINK_RESEND'],
        },
      });
      // Logged only when a mail is actually queued: no entry for unknown emails or cooldown repeats.
      await writeActivityLog(deps.db, {
        actorType: 'GUEST',
        actorEmail: normalizedEmail,
        actorName: first.guestName,
        action: 'MANAGE_LINK_RESEND',
        targetType: 'RESERVATION',
        targetId: first.id,
        targetSummary: reservationSummary(first),
        details: 'Guest requested the manage link email again',
      });
    }
    triggerOutboxImmediate(deps.notifications.outbox);
  }

  return { message: RESEND_SENT_MESSAGE, matchedCount: upcoming.length };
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

  if (!matched) throw lookupNotFound();
  if (row.status === 'PENDING_PAYMENT') {
    throw new ConflictError(
      'RESERVATION_PAYMENT_INCOMPLETE',
      'The booking was left before payment and is not confirmed. Start a new booking in about 10 minutes.',
    );
  }
  // CONFIRMED / CANCELLED until visit + 10 min only; past visits, NO_SHOW and EXPIRED look like no match.
  const visible =
    (row.status === 'CONFIRMED' || row.status === 'CANCELLED') && !isVisitDone(row.reservedAt, deps.clock.now());
  if (!visible) throw lookupNotFound();

  const manageToken = issueManageToken(deps.manageTokenSecret, row.id, row.manageTokenVersion);
  const base = deps.bookingOrigin.replace(/\/$/, '');
  return {
    manageToken,
    manageUrl: `${base}/r/${manageToken}`,
  };
}
