import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { isVisitDone } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import {
  branchOperatingHours,
  branches,
  outboxJobs,
  publicHolidays,
  reservationPayments,
  isStaffVisibleStatus,
  legacyReservationPayments,
  reservations,
  slotDefaults,
  slotOverrides,
} from '../../infra/db/schema/index.js';
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import { acquireAdvisoryLocks, SETTLEMENT_LOCK_KEY, slotLockKey } from '../../infra/lock/advisory-lock.js';
import { assertNoOtherActiveReservation, customerLockKeys } from '../reservations/repo.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { findUnsettledPayment } from '../admin-ops/settlement-statements.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import {
  enqueueReservationEventNotifications,
  loadSystemTemplate,
  resendUnsentDepositRequest,
  type NotificationRuntimeConfig,
} from '../notifications/service.js';
import { autoCancelsWhenUnpaid } from '../payments/jobs.js';
import { cancelUnsentDepositMails, cancelUnsentStaffRequestMails, triggerOutboxImmediate } from '../notifications/outbox.js';
import {
  deriveGuestCountryCode,
  generateReservationCode,
  normalizeAndValidateGuestName,
  normalizeGuestEmail,
  validateE164Phone,
} from '../reservations/policy.js';
import {
  addDaysYmd,
  formatKstDate,
  getKstDayOfWeek,
  kstDateTimeToUtc,
  toHHMM,
} from '../slots/policy.js';
import { deleteReservationRows, maskReservationActivityLogs } from '../system/jobs.js';
import {
  assertNoDepositJobInProgress,
  assertWithinAuthorizationValidity,
  defaultDepositAction,
  enqueueDepositAction,
  findActiveAuthorizedPayment,
  runDepositOutbox,
} from '../payments/deposit-actions.js';
import {
  calcCancelPenaltyRate,
  calcDepositUsd,
  DEPOSIT_REQUEST_MIN_LEAD_MS,
  depositRequestDeadline,
  owedDepositDeadline,
  STAFF_PAX_REQUEST,
} from '../payments/policy.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import { getAdminReservationDetail } from './query-service.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';

type NotifyInput = Omit<
  Parameters<typeof enqueueReservationEventNotifications>[2],
  'reservation' | 'branch'
>;

// Runs inside the domain transaction (transactional outbox, notification-and-template-policy.md 3.1);
// callers run triggerOutbox after commit.
async function notifyReservation(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig | undefined,
  reservationId: string,
  input: NotifyInput,
): Promise<void> {
  if (!cfg) return;
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (row) await enqueueReservationEventNotifications(db, cfg, { ...row, ...input });
}

function triggerOutbox(cfg: NotificationRuntimeConfig | undefined): void {
  if (cfg) triggerOutboxImmediate(cfg.outbox);
  cfg?.holdSavedCardsNow?.();
}

// A DEPOSIT_PENDING reservation (staff-made deposit-sized party, or moved by a branch transfer) gets the deposit payment request mail,
// the same one and request key as an imported legacy deposit (payment-and-deposit-policy.md 3.6): the reminder,
// auto-cancel and the console's unpaid list key on it. No email (or a moved row already past its deadline): no mail,
// branch + HQ are told to call the guest.
async function requestDeposit(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig | undefined,
  reservation: { id: string; guestEmail: string; depositDueAt: Date },
  now: Date,
): Promise<void> {
  if (!cfg) return;
  const open = now < reservation.depositDueAt;
  // A template turned off in the console is handled like a missing email, so nothing is cancelled unannounced.
  const mailable = open && reservation.guestEmail && (await loadSystemTemplate(db, 'DEPOSIT_REQUESTED'));
  if (mailable) {
    await notifyReservation(db, cfg, reservation.id, {
      emailTemplate: 'DEPOSIT_REQUESTED',
      // One mail per request (a party back into the deposit range after dropping below it is asked again). Imported rows use the bare
      // `legacy-deposit-pending:<id>` key.
      emailRequestKey: `deposit-request:${reservation.id}:${reservation.depositDueAt.getTime()}`,
      sendTelegram: false,
    });
    return;
  }
  const due = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(reservation.depositDueAt)
    .replace(',', '')
    .replace('-', '/');
  await notifyReservation(db, cfg, reservation.id, {
    telegramTitle: '예약금 미결제',
    telegramTargets: ['BRANCH', 'HQ'],
    telegramEventType: 'DEPOSIT_PENDING_STAFF_CONTACT',
    // Staff-requested rows are auto-cancelled at the deadline even without the mail; an imported row past it is not.
    extraTelegramLine: open
      ? `직원 연락 필요: ${reservation.guestEmail ? '결제 안내 메일 템플릿이 꺼져 있어' : '고객 이메일이 없어'} 결제 안내 메일을 보내지 못했습니다. ${due}까지 결제 링크를 전달해 주세요(미결제 시 자동 취소).`
      : '직원 연락 필요: 결제 기한이 지나 결제 안내 메일을 보내지 않았습니다. 자동 취소되지 않으니 고객에게 연락해 주세요.',
  });
}

// Staff raised the deposit of a booking that holds nothing yet: the guest gets one DEPOSIT_AMOUNT_CHANGED mail in place of
// BOOKING_MODIFIED (payment-and-deposit-policy.md 3.4.0). A saved card waiting for its hold: the new size applied at once.
// Owed (DEPOSIT_PENDING / AUTH_FAILED): `request` is the size staff asked for, applied once paid by the unchanged deadline
// (owedDepositDeadline, 3.4.1); the mail shows the requested size and amount. Returns false when it was not mailed: the
// caller sends BOOKING_MODIFIED as before and, for an owed deposit, branch + HQ are told to pass the request on. A hold
// stopped by our own provider error (the guest was never told of the refusal) is not mailed either.
async function mailDepositChange(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig | undefined,
  reservationId: string,
  previous: typeof reservations.$inferSelect,
  now: Date,
  request?: { pax: number; depositUsd: number },
): Promise<boolean> {
  if (!cfg) return false;
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) return false;
  const r = row.reservation;
  const owed = r.depositStatus === 'DEPOSIT_PENDING' || r.depositStatus === 'AUTH_FAILED';
  const deadline = owedDepositDeadline(r);
  const [stopped] =
    r.depositStatus === 'AUTH_FAILED'
      ? await db
          .select({ id: reservationPayments.id })
          .from(reservationPayments)
          .where(and(eq(reservationPayments.reservationId, r.id), sql`${reservationPayments.rawPayload}->>'holdRetryStopped' = 'true'`))
          .limit(1)
      : [];
  const cancels = owed && (await autoCancelsWhenUnpaid(db, r.id));
  const blocker = !r.guestEmail
    ? '고객 이메일 없음'
    : stopped
      ? '시스템 오류로 가승인 중단'
      : owed && now >= deadline
        ? '결제 기한 지남'
        : !(await loadSystemTemplate(db, 'DEPOSIT_AMOUNT_CHANGED'))
          ? '메일 템플릿 꺼짐'
          : null;
  if (!blocker) {
    await enqueueReservationEventNotifications(db, cfg, {
      ...row,
      // The mail reads the requested size and deposit; `previous` gives the "Guests 6 -> 10" change row.
      ...(request ? { reservation: { ...r, pax: request.pax, depositAmount: request.depositUsd.toFixed(2) } } : {}),
      previous,
      emailTemplate: 'DEPOSIT_AMOUNT_CHANGED',
      // One mail per raise: a second raise must not be deduped against the first.
      emailRequestKey: `deposit-amount-changed:${r.id}:${now.getTime()}`,
      sendTelegram: false,
    });
    return true;
  }
  if (owed) {
    await enqueueReservationEventNotifications(db, cfg, {
      ...row,
      telegramTitle: r.depositStatus === 'AUTH_FAILED' ? '예약금 가승인 실패' : '예약금 미결제',
      telegramTargets: ['BRANCH', 'HQ'],
      telegramEventType: 'DEPOSIT_PENDING_STAFF_CONTACT',
      extraTelegramLine: `직원 연락 필요: 인원 ${r.pax}→${request?.pax ?? r.pax}명 변경 요청(예약금 $${(request?.depositUsd ?? Number(r.depositAmount)).toFixed(2)})의 예약금 변경 안내 메일을 보내지 못했습니다(${blocker}). 고객에게 예약 관리 링크를 전달해 주세요(결제해야 인원 반영${cancels ? ', 기한까지 미결제 시 예약 자동 취소' : ''}).`,
    });
  }
  return false;
}

async function hasLegacyPayment(tx: Pick<Db, 'select'>, reservationId: string): Promise<boolean> {
  const [legacy] = await tx
    .select({ id: reservationPayments.id })
    .from(reservationPayments)
    .where(and(eq(reservationPayments.reservationId, reservationId), eq(reservationPayments.provider, 'legacy_squarespace')))
    .limit(1);
  return Boolean(legacy);
}

// A later staff edit keeps an open party-increase request payable (new version, date and time); a new party size
// replaces it. A guest's own checkout is left alone (it fails on the version check, as before).
async function carryStaffPaxRequest(
  tx: Pick<Db, 'update'>,
  reservationId: string,
  // dueAt: an unpaid deposit's deadline moves with the date (AUTH_FAILED), and its open request with it.
  next: { version: number; reservedDate: string; slotTime: string; paxChanged: boolean; now: Date; dueAt?: Date },
): Promise<boolean> {
  const open = and(
    eq(reservationPayments.reservationId, reservationId),
    eq(reservationPayments.paymentKind, 'INCREMENTAL'),
    eq(reservationPayments.status, 'CREATED'),
    sql`${reservationPayments.rawPayload}->>'requestedBy' = ${STAFF_PAX_REQUEST}`,
  );
  if (next.paxChanged) {
    // Returns whether a request ended, so its unsent mail is closed (cancelUnsentStaffRequestMails).
    const ended = await tx.update(reservationPayments).set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: next.now }).where(open).returning({ id: reservationPayments.id });
    return ended.length > 0;
  }
  await tx
    .update(reservationPayments)
    .set({
      baseVersion: next.version,
      pendingChangesJson: sql`coalesce(${reservationPayments.pendingChangesJson}, '{}'::jsonb) || ${JSON.stringify({ reservedDate: next.reservedDate, slotTime: next.slotTime })}::jsonb`,
      ...(next.dueAt ? { pendingExpiresAt: next.dueAt } : {}),
      updatedAt: next.now,
    })
    .where(open);
  return false;
}

// Party-increase request mail: shows the new size and deposit; unpaid, nothing changes (no auto-cancel). No email or the
// template turned off: branch + HQ are told to pass the manage link on.
async function requestPaxIncrease(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig | undefined,
  reservationId: string,
  req: { pax: number; depositUsd: number; dueAt: Date },
): Promise<void> {
  if (!cfg) return;
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) return;
  const mailable = row.reservation.guestEmail && (await loadSystemTemplate(db, 'PAX_INCREASE_REQUESTED'));
  if (mailable) {
    // The mail reads the requested size and deposit; `previous` gives the "Guests 8 -> 9" change row.
    await enqueueReservationEventNotifications(db, cfg, {
      reservation: { ...row.reservation, pax: req.pax, depositAmount: req.depositUsd.toFixed(2), depositStatus: 'DEPOSIT_PENDING', depositDueAt: req.dueAt },
      branch: row.branch,
      previous: row.reservation,
      emailTemplate: 'PAX_INCREASE_REQUESTED',
      emailRequestKey: `pax-increase-request:${reservationId}:${req.dueAt.getTime()}`,
      sendTelegram: false,
    });
    return;
  }
  const due = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(req.dueAt);
  await enqueueReservationEventNotifications(db, cfg, {
    ...row,
    telegramTitle: '예약금 미결제',
    telegramTargets: ['BRANCH', 'HQ'],
    telegramEventType: 'DEPOSIT_PENDING_STAFF_CONTACT',
    extraTelegramLine: `직원 연락 필요: ${row.reservation.guestEmail ? '결제 안내 메일 템플릿이 꺼져 있어' : '고객 이메일이 없어'} 인원 변경(${row.reservation.pax}→${req.pax}명) 결제 안내 메일을 보내지 못했습니다. ${due}까지 예약 관리 링크를 전달해 주세요(미결제 시 원래 인원 유지).`,
  });
}

// A staff-requested deposit is paid within an hour of the request, so it cannot be asked for less than 2 hours before the visit.
function assertDepositRequestLead(reservedAt: Date, now: Date): void {
  if (reservedAt.getTime() - now.getTime() < DEPOSIT_REQUEST_MIN_LEAD_MS) {
    throw new DomainError(422, 'DEPOSIT_REQUEST_TOO_LATE', '방문 2시간 전부터는 예약금 결제가 필요한 예약을 추가하거나, 예약금이 늘어나도록 인원을 바꿀 수 없습니다.', {
      reservedAt: reservedAt.toISOString(),
    });
  }
}

function assertOverbookingReason(allowOverbooking: boolean, reason?: string | null): void {
  if (allowOverbooking && (!reason || reason.trim().length === 0)) {
    throw new ValidationError('reason is required when allowOverbooking is true.', {
      field: 'reason',
    });
  }
}

async function assertAdminSlotAllowed(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  params: {
    branch: typeof branches.$inferSelect;
    reservedDate: string;
    slotTimeSql: string;
    pax: number;
    allowOverbooking: boolean;
    now: Date;
    excludeReservationId?: string;
  },
): Promise<void> {
  const { branch, reservedDate, slotTimeSql, pax, allowOverbooking, now, excludeReservationId } =
    params;

  const slotUtc = kstDateTimeToUtc(reservedDate, slotTimeSql);
  if (slotUtc.getTime() < now.getTime()) {
    throw new ValidationError('Cannot book a time slot in the past.', { field: 'reservedDate' });
  }

  if (pax > 100 || (!allowOverbooking && pax > branch.maxPax)) {
    throw new ValidationError(
      `Party size exceeds allowed limit (${allowOverbooking ? 100 : branch.maxPax}).`,
      { field: 'pax', maxPax: branch.maxPax },
      'MAX_PAX_EXCEEDED',
    );
  }

  if (allowOverbooking) return;

  const [hoursRows, holidayRows, defaultRows, overrideRows, bookedRows] = await Promise.all([
    tx
      .select()
      .from(branchOperatingHours)
      .where(eq(branchOperatingHours.branchId, branch.id)),
    tx
      .select({ date: publicHolidays.holidayDate })
      .from(publicHolidays)
      .where(and(eq(publicHolidays.holidayDate, reservedDate), eq(publicHolidays.isActive, true)))
      .limit(1),
    tx
      .select({ capacity: slotDefaults.capacity })
      .from(slotDefaults)
      .where(and(eq(slotDefaults.branchId, branch.id), eq(slotDefaults.slotTime, slotTimeSql)))
      .limit(1),
    tx
      .select({ capacity: slotOverrides.capacity })
      .from(slotOverrides)
      .where(
        and(
          eq(slotOverrides.branchId, branch.id),
          eq(slotOverrides.overrideDate, reservedDate),
          eq(slotOverrides.slotTime, slotTimeSql),
        ),
      )
      .limit(1),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(reservations)
      .where(
        and(
          eq(reservations.branchId, branch.id),
          eq(reservations.reservedDate, reservedDate),
          eq(reservations.slotTime, slotTimeSql),
          inArray(reservations.status, ['CONFIRMED', 'PENDING_PAYMENT']),
          ...(excludeReservationId ? [ne(reservations.id, excludeReservationId)] : []),
        ),
      ),
  ]);

  const actualDow = getKstDayOfWeek(reservedDate);
  const effectiveDow = holidayRows.length > 0 ? 0 : actualDow;
  const hours = hoursRows.find((h) => h.dayOfWeek === effectiveDow);
  if (!hours || hours.isClosed) {
    throw new ConflictError('BRANCH_CLOSED', 'The branch is closed on the selected date.');
  }
  if (slotTimeSql < hours.openTime || slotTimeSql > hours.closeTime) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is outside operating hours.');
  }
  if (
    hours.breakStartTime &&
    hours.breakEndTime &&
    slotTimeSql >= hours.breakStartTime &&
    slotTimeSql < hours.breakEndTime
  ) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is during break time.');
  }

  const defaultCap = defaultRows[0]?.capacity ?? null;
  if (defaultCap === null) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot does not exist for this branch.');
  }
  const effectiveCap = overrideRows[0]?.capacity ?? defaultCap;
  const booked = bookedRows[0]?.count ?? 0;
  if (effectiveCap <= 0 || booked >= effectiveCap) {
    throw new ConflictError('SLOT_FULL', 'Selected time slot is fully booked.');
  }
}

export async function createAdminReservation(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  body: {
    branchId: string;
    reservedDate: string;
    slotTime: string;
    pax: number;
    guestName: string;
    guestEmail: string;
    guestPhone: string;
    internalNotes?: string | null | undefined;
    privateNotes?: string | null | undefined;
    allowOverbooking: boolean;
    reason?: string | null | undefined;
  },
  ip?: string | null,
  notifications?: NotificationRuntimeConfig,
) {
  assertBranchAccess(principal, body.branchId);
  assertOverbookingReason(body.allowOverbooking, body.reason);

  const guestName = normalizeAndValidateGuestName(body.guestName);
  const guestEmail = normalizeGuestEmail(body.guestEmail);
  const guestPhone = validateE164Phone(body.guestPhone);
  const guestCountryCode = deriveGuestCountryCode(guestPhone);
  const slotTimeSql = `${body.slotTime}:00`;
  const now = clock.now();
  const deposit = calcDepositUsd(body.pax, (await getBookingPolicy(db)).depositTiers);
  if (deposit > 0) assertDepositRequestLead(kstDateTimeToUtc(body.reservedDate, slotTimeSql), now);
  const depositDueAt = deposit > 0 ? depositRequestDeadline(now) : null;

  const createdId = await db.transaction(async (tx) => {
    const [branch] = await tx
      .select()
      .from(branches)
      .where(eq(branches.id, body.branchId))
      .limit(1);
    if (!branch) throw new NotFoundError('Branch not found.');

    await acquireAdvisoryLocks(tx, [
      slotLockKey(branch.id, body.reservedDate, slotTimeSql),
      ...customerLockKeys(guestEmail, guestPhone),
    ]);
    // Same rule as public booking; an in-flight customer payment also blocks (staff never expire it).
    await assertNoOtherActiveReservation(tx, { email: guestEmail, phone: guestPhone }, now);

    await assertAdminSlotAllowed(tx, {
      branch,
      reservedDate: body.reservedDate,
      slotTimeSql,
      pax: body.pax,
      allowOverbooking: body.allowOverbooking,
      now,
    });

    let inserted: { id: string; reservationCode: string } | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateReservationCode();
      const rows = await tx
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: branch.id,
          reservedDate: body.reservedDate,
          slotTime: slotTimeSql,
          reservedAt: kstDateTimeToUtc(body.reservedDate, slotTimeSql),
          pax: body.pax,
          guestName,
          guestEmail,
          guestPhone,
          guestCountryCode,
          internalNotes: body.internalNotes ?? null,
          privateNotes: body.privateNotes ?? null,
          status: 'CONFIRMED',
          // A deposit-sized party owes the online deposit tiers, paid from the mailed link (payment-and-deposit-policy.md 3.6).
          depositStatus: deposit > 0 ? 'DEPOSIT_PENDING' : 'NA',
          depositAmount: deposit.toFixed(2),
          depositDueAt,
          createdByAdminId: principal.id,
        })
        .onConflictDoNothing({ target: reservations.reservationCode })
        .returning({ id: reservations.id, reservationCode: reservations.reservationCode });
      if (rows[0]) {
        inserted = rows[0];
        break;
      }
    }
    if (!inserted) throw new Error('Failed to generate unique reservation code.');

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: 'RESERVATION_CREATE',
      targetType: 'RESERVATION',
      targetId: inserted.id,
      targetSummary: `${inserted.reservationCode} / ${guestName} (${body.pax})`,
      changes: {
        branchId: branch.id,
        reservedDate: body.reservedDate,
        slotTime: body.slotTime,
        pax: body.pax,
        allowOverbooking: body.allowOverbooking,
      },
      details: body.reason ?? null,
    });

    await notifyReservation(tx, notifications, inserted.id, {
      emailTemplate: 'BOOKING_CONFIRMED',
      telegramTitle: '신규 예약',
    });
    if (depositDueAt) await requestDeposit(tx, notifications, { id: inserted.id, guestEmail, depositDueAt }, now);
    return inserted.id;
  });
  triggerOutbox(notifications);
  return getAdminReservationDetail(db, principal, createdId);
}

export async function updateAdminReservation(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  reservationId: string,
  body: {
    version: number;
    reservedDate?: string | undefined;
    slotTime?: string | undefined;
    pax?: number | undefined;
    guestName?: string | undefined;
    guestPhone?: string | undefined;
    internalNotes?: string | null | undefined;
    privateNotes?: string | null | undefined;
    allowOverbooking: boolean;
    reason?: string | null | undefined;
    branchId?: unknown;
    notes?: unknown;
  },
  ip?: string | null,
  notifications?: NotificationRuntimeConfig,
) {
  if (body.branchId !== undefined) {
    throw new ValidationError('Use POST /admin/reservations/:id/transfer to change branch.', {
      field: 'branchId',
    });
  }
  if (body.notes !== undefined) {
    throw new ValidationError('Customer notes are read-only; use internalNotes instead.', {
      field: 'notes',
    });
  }
  assertOverbookingReason(body.allowOverbooking, body.reason);

  const now = clock.now();

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .limit(1);
    if (!existing || !isStaffVisibleStatus(existing.status)) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, existing.branchId);

    if (existing.version !== body.version) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Reservation was modified by another user. Please refresh.',
        { currentVersion: existing.version },
      );
    }

    const nextDate = body.reservedDate ?? existing.reservedDate;
    const nextSlotSql = body.slotTime ? `${body.slotTime}:00` : existing.slotTime;
    const nextPax = body.pax ?? existing.pax;
    // reservation-api.md 1: only a new/changed name is validated, so unchanged legacy (non-English) names still save.
    const nextGuestName =
      body.guestName === undefined || body.guestName.trim().replace(/\s+/g, ' ') === existing.guestName
        ? existing.guestName
        : normalizeAndValidateGuestName(body.guestName);
    const nextGuestPhone =
      body.guestPhone !== undefined ? validateE164Phone(body.guestPhone) : existing.guestPhone;
    const nextCountryCode =
      body.guestPhone !== undefined
        ? deriveGuestCountryCode(nextGuestPhone)
        : existing.guestCountryCode;
    const nextInternalNotes =
      body.internalNotes !== undefined ? body.internalNotes : existing.internalNotes;
    const nextPrivateNotes =
      body.privateNotes !== undefined ? body.privateNotes : existing.privateNotes;

    if (nextDate !== existing.reservedDate && existing.depositStatus === 'AUTHORIZED') {
      assertWithinAuthorizationValidity(await findActiveAuthorizedPayment(tx, existing.id), nextDate);
    }

    const slotOrPaxChanged =
      nextDate !== existing.reservedDate ||
      nextSlotSql !== existing.slotTime ||
      nextPax !== existing.pax;
    // A new phone, or a past visit moved into the future, could give the guest a second upcoming reservation.
    const nextReservedAt = kstDateTimeToUtc(nextDate, nextSlotSql);
    const checkGuest =
      existing.status === 'CONFIRMED' &&
      nextReservedAt > now &&
      (nextGuestPhone !== existing.guestPhone || existing.reservedAt <= now);

    await acquireAdvisoryLocks(tx, [
      ...(slotOrPaxChanged
        ? [
            slotLockKey(existing.branchId, existing.reservedDate, existing.slotTime),
            slotLockKey(existing.branchId, nextDate, nextSlotSql),
          ]
        : []),
      ...(checkGuest ? customerLockKeys(existing.guestEmail, nextGuestPhone) : []),
    ]);
    if (checkGuest) {
      await assertNoOtherActiveReservation(tx, { email: existing.guestEmail, phone: nextGuestPhone }, now, existing.id);
    }

    if (slotOrPaxChanged) {
      const [branch] = await tx
        .select()
        .from(branches)
        .where(eq(branches.id, existing.branchId))
        .limit(1);
      if (!branch) throw new NotFoundError('Branch not found.');

      await assertAdminSlotAllowed(tx, {
        branch,
        reservedDate: nextDate,
        slotTimeSql: nextSlotSql,
        pax: nextPax,
        allowOverbooking: body.allowOverbooking,
        now,
        excludeReservationId: existing.id,
      });
    }

    // Staff raising the party into a higher deposit tier (4 -> 5, 8 -> 9, 11 -> 21) asks the guest to pay first: the new size
    // waits in an INCREMENTAL payment row and applies on payment; unpaid within an hour, the reservation stays as it was
    // (payment-and-deposit-policy.md 3.4.1). A visit already under way or past is only a headcount correction: no deposit.
    // A deposit paid on the old website is not a hold here, so its party changes as before.
    // Pax-change deposit rule (payment-and-deposit-policy.md 3.4.0): current tiers, compared by amount (tiers may have gaps
    // or dip). Not retroactive: an unchanged party keeps its stored deposit even if the tiers changed since.
    const nextDepositUsd = nextPax === existing.pax ? Number(existing.depositAmount) : calcDepositUsd(nextPax, (await getBookingPolicy(tx)).depositTiers);
    // An unpaid deposit (refused hold, staff request) follows the party: up only with more guests, down only with fewer.
    const owedUsd = Number(existing.depositAmount);
    const nextOwedUsd =
      nextPax > existing.pax ? Math.max(nextDepositUsd, owedUsd) : nextPax < existing.pax ? Math.min(nextDepositUsd, owedUsd) : owedUsd;
    const heldUsd = existing.depositStatus === 'NA' ? 0 : existing.depositStatus === 'AUTHORIZED' ? Number(existing.depositAmount) : null;
    const raises =
      existing.status === 'CONFIRMED' &&
      heldUsd !== null &&
      nextPax > existing.pax && // a smaller party never asks for a deposit
      nextDepositUsd > heldUsd &&
      nextReservedAt > now &&
      !(await hasLegacyPayment(tx, existing.id));
    const owed = existing.depositStatus === 'AUTH_FAILED' || existing.depositStatus === 'DEPOSIT_PENDING';
    // The unpaid deposit's deadline after this edit (AUTH_FAILED: from the new date); a request opened now keeps it.
    const owedDueAt = owed ? owedDepositDeadline({ ...existing, reservedDate: nextDate }) : null;
    // An unpaid deposit that grows with the party: the new size waits for payment like `raises`, but by the original
    // deadline, and unpaid the whole reservation is auto-cancelled as before (3.4.1, owner 2026.12.26). Past the deadline
    // (an imported row staff handle) the size applies at once, as before.
    const owedUp = existing.status === 'CONFIRMED' && owed && nextOwedUsd > owedUsd && nextReservedAt > now;
    const raisesOwed = owedUp && owedDueAt !== null && now < owedDueAt;
    // Past the deadline the owed size applies at once (no request), so it is a headcount correction, not a deposit request.
    if (raises || raisesOwed) assertDepositRequestLead(nextReservedAt, now);
    const appliedPax = raises || raisesOwed ? existing.pax : nextPax;
    // A saved card is not held yet: the amount it will be held for just goes up (same as a guest's own change, policy 3.6).
    const raisesSavedCard = existing.depositStatus === 'CARD_SAVED' && nextPax > existing.pax && nextDepositUsd > Number(existing.depositAmount);

    const updatedRows = await tx
      .update(reservations)
      .set({
        reservedDate: nextDate,
        slotTime: nextSlotSql,
        reservedAt: nextReservedAt,
        pax: appliedPax,
        guestName: nextGuestName,
        guestPhone: nextGuestPhone,
        guestCountryCode: nextCountryCode,
        internalNotes: nextInternalNotes,
        privateNotes: nextPrivateNotes,
        // An owed deposit (refused hold, unpaid legacy deposit) is no longer owed once the party needs none.
        ...((existing.depositStatus === 'AUTH_FAILED' || existing.depositStatus === 'DEPOSIT_PENDING') && nextOwedUsd === 0
          ? { depositStatus: 'NA' as const, depositAmount: '0.00', depositDueAt: null }
          : {}),
        // Still owed: show what the guest will pay for the new party (deadline and mail unchanged). A raise waits in its request.
        ...(owed && nextOwedUsd > 0 && !raisesOwed
          ? { depositAmount: nextOwedUsd.toFixed(2) }
          : {}),
        ...(raisesSavedCard ? { depositAmount: nextDepositUsd.toFixed(2) } : {}),
        version: existing.version + 1,
        updatedAt: now,
      })
      .where(and(eq(reservations.id, existing.id), eq(reservations.version, body.version)))
      .returning({ id: reservations.id });

    if (!updatedRows.length) {
      throw new ConflictError('VERSION_CONFLICT', 'Reservation version conflict.');
    }
    if (raisesSavedCard) {
      await tx
        .update(reservationPayments)
        .set({ authorizedAmount: nextDepositUsd.toFixed(2), updatedAt: now })
        .where(and(eq(reservationPayments.reservationId, existing.id), eq(reservationPayments.status, 'CARD_SAVED')));
    }
    // The owed amount changed: a checkout the guest opened at the old amount can no longer complete (its authorize finds it
    // EXPIRED; a Stripe hold confirmed on it anyway is voided as a late one). Reopening the payment screen prices the new amount.
    // Before the request below is opened, so it is not expired with them.
    if (owed && nextOwedUsd !== owedUsd) {
      await tx
        .update(reservationPayments)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(
          and(
            eq(reservationPayments.reservationId, existing.id),
            eq(reservationPayments.paymentKind, 'INCREMENTAL'),
            eq(reservationPayments.status, 'CREATED'),
          ),
        );
    }
    const paxRequestDueAt = raises ? depositRequestDeadline(now) : raisesOwed ? owedDueAt : null;
    const paxRequestUsd = raisesOwed ? nextOwedUsd : nextDepositUsd;
    const requestEnded = await carryStaffPaxRequest(tx, existing.id, {
      version: existing.version + 1,
      reservedDate: nextDate,
      slotTime: toHHMM(nextSlotSql),
      paxChanged: nextPax !== existing.pax,
      now,
      ...(owedDueAt ? { dueAt: owedDueAt } : {}),
    });
    if (paxRequestDueAt) {
      await tx.insert(reservationPayments).values({
        reservationId: existing.id,
        paymentKind: 'INCREMENTAL',
        authorizedAmount: paxRequestUsd.toFixed(2),
        currency: 'USD',
        status: 'CREATED',
        pendingChangesJson: { reservedDate: nextDate, slotTime: toHHMM(nextSlotSql), pax: nextPax, notes: existing.notes },
        baseVersion: existing.version + 1,
        pendingExpiresAt: paxRequestDueAt,
        rawPayload: { requestedBy: STAFF_PAX_REQUEST },
      });
    }
    // The deposit changed (owed amount raised, lowered or dropped; saved-card amount raised): an unsent deposit mail shows the old
    // amount, so it is dropped. Raised: DEPOSIT_AMOUNT_CHANGED goes out below. Lowered: no new mail (3.4.0: a decrease never asks for
    // payment), unless that dropped mail was the guest's only request: then it goes out with the new amount.
    // A replaced staff request: its unsent mail asks for the old size (19 -> 20 then 12 must not mail 20 guests). If the guest still
    // owes the original deposit and was never asked for it, the original request goes out instead (3.4.0).
    let closed = requestEnded ? await cancelUnsentStaffRequestMails(tx, existing.id, now) : 0;
    if (raisesOwed || raisesSavedCard || (owed && nextOwedUsd < owedUsd)) {
      closed += await cancelUnsentDepositMails(
        tx,
        existing.id,
        nextOwedUsd === 0 ? 'Cancelled: deposit no longer required' : 'Cancelled: deposit amount changed',
        now,
      );
    }
    if (notifications && owed && nextOwedUsd > 0 && !raisesOwed && (nextOwedUsd < owedUsd || requestEnded)) {
      await resendUnsentDepositRequest(tx, notifications, existing.id, closed, now);
    }
    const cancelsIfUnpaid = raisesOwed && (await autoCancelsWhenUnpaid(tx, existing.id));

    const changes: Record<string, { before: unknown; after: unknown }> = {};
    if (nextDate !== existing.reservedDate) {
      changes.reservedDate = { before: existing.reservedDate, after: nextDate };
    }
    if (nextSlotSql !== existing.slotTime) {
      changes.slotTime = { before: toHHMM(existing.slotTime), after: toHHMM(nextSlotSql) };
    }
    if (appliedPax !== existing.pax) changes.pax = { before: existing.pax, after: appliedPax };
    if (paxRequestDueAt) changes.paxRequested = { before: existing.pax, after: nextPax };
    if (nextGuestName !== existing.guestName) {
      changes.guestName = { before: existing.guestName, after: nextGuestName };
    }
    if (nextGuestPhone !== existing.guestPhone) {
      changes.guestPhone = { before: existing.guestPhone, after: nextGuestPhone };
    }
    if (nextInternalNotes !== existing.internalNotes) {
      changes.internalNotes = { before: existing.internalNotes, after: nextInternalNotes };
    }
    if (nextPrivateNotes !== existing.privateNotes) {
      changes.privateNotes = { before: existing.privateNotes, after: nextPrivateNotes };
    }

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: 'RESERVATION_UPDATE',
      targetType: 'RESERVATION',
      targetId: existing.id,
      targetSummary: `${existing.reservationCode} / ${nextGuestName} (${appliedPax})`,
      changes,
      details: paxRequestDueAt
        ? [
            body.reason,
            `인원 ${existing.pax}→${nextPax}명 변경 요청: 예약금 $${paxRequestUsd.toFixed(2)} USD 결제 후 반영${cancelsIfUnpaid ? '(기한까지 미결제 시 예약 자동 취소)' : ''}`,
          ]
            .filter(Boolean)
            .join(' / ')
        : (body.reason ?? null),
    });

    // Memo-only edits (internal/private notes) notify nobody; telegram only for date/time/pax.
    // The before/after diff (strike-through) is drawn from `previous` by the notification templates.
    const customerVisible = ['reservedDate', 'slotTime', 'pax', 'guestName', 'guestPhone'].some(
      (k) => k in changes,
    );
    // A raised unpaid/saved-card deposit: its DEPOSIT_AMOUNT_CHANGED mail (change summary included) replaces BOOKING_MODIFIED.
    const depositMailed =
      (raisesOwed || raisesSavedCard) &&
      (await mailDepositChange(tx, notifications, existing.id, existing, now, raisesOwed ? { pax: nextPax, depositUsd: nextOwedUsd } : undefined));
    if (customerVisible) {
      await notifyReservation(tx, notifications, reservationId, {
        ...(depositMailed ? {} : { emailTemplate: 'BOOKING_MODIFIED' as const }),
        telegramTitle: '예약 변경',
        sendTelegram: ['reservedDate', 'slotTime', 'pax'].some((k) => k in changes),
        previous: existing,
      });
    }
    if (raises && paxRequestDueAt) {
      await requestPaxIncrease(tx, notifications, existing.id, { pax: nextPax, depositUsd: nextDepositUsd, dueAt: paxRequestDueAt });
    }
  });
  triggerOutbox(notifications);
  return getAdminReservationDetail(db, principal, reservationId);
}

export async function changeAdminReservationStatus(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  reservationId: string,
  body: {
    version: number;
    status: 'CONFIRMED' | 'NO_SHOW' | 'CANCELLED';
    depositAction?: 'VOID' | 'CAPTURE_50' | 'CAPTURE_100' | undefined;
    reason?: string | null | undefined;
  },
  ip?: string | null,
  notifications?: NotificationRuntimeConfig,
) {
  const now = clock.now();
  const todayKst = formatKstDate(now);

  const deposit = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .limit(1);
    if (!existing || !isStaffVisibleStatus(existing.status)) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, existing.branchId);

    if (existing.version !== body.version) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Reservation was modified by another user. Please refresh.',
        { currentVersion: existing.version },
      );
    }

    if (existing.status === body.status) {
      throw new ConflictError('CONFLICT', `Reservation is already ${body.status}.`);
    }

    if (body.status === 'NO_SHOW') {
      if (existing.status !== 'CONFIRMED') {
        throw new ConflictError('CONFLICT', 'Only CONFIRMED reservations can be marked NO_SHOW.');
      }
      const maxNoShowDate = addDaysYmd(existing.reservedDate, 1);
      if (!isVisitDone(existing.reservedAt, now) || todayKst > maxNoShowDate) {
        throw new ConflictError(
          'NO_SHOW_WINDOW_INVALID',
          'NO_SHOW can only be marked from 10 minutes after visit time through D+1.',
        );
      }
    } else if (body.status === 'CONFIRMED') {
      if (existing.status !== 'NO_SHOW' && existing.status !== 'CANCELLED') {
        throw new ConflictError('CONFLICT', 'Only NO_SHOW or CANCELLED reservations can be restored to CONFIRMED.');
      }
      if (principal.role !== 'ADMIN') {
        throw new ForbiddenError('Only ADMIN can restore a reservation.', 'FORBIDDEN');
      }
      if (!body.reason || body.reason.trim().length === 0) {
        throw new ValidationError('reason is required when restoring a reservation.', {
          field: 'reason',
        });
      }
      if (existing.status === 'CANCELLED' && existing.transferredToReservationId) {
        throw new ConflictError('CONFLICT', 'A reservation cancelled by branch transfer cannot be restored.', {
          reason: 'TRANSFERRED',
        });
      }
      if (existing.status === 'CANCELLED') {
        // The guest may have booked again after cancelling: keep one upcoming reservation per guest.
        await acquireAdvisoryLocks(tx, customerLockKeys(existing.guestEmail, existing.guestPhone));
        await assertNoOtherActiveReservation(tx, { email: existing.guestEmail, phone: existing.guestPhone }, now, existing.id);
        // The cancel freed the seat: re-check past slot, hours and capacity like a new booking.
        const [branch] = await tx.select().from(branches).where(eq(branches.id, existing.branchId)).limit(1);
        if (!branch) throw new NotFoundError('Branch not found.');
        await assertAdminSlotAllowed(tx, {
          branch,
          reservedDate: existing.reservedDate,
          slotTimeSql: existing.slotTime,
          pax: existing.pax,
          allowOverbooking: false,
          now,
          excludeReservationId: existing.id,
        });
      }
    } else if (body.status === 'CANCELLED') {
      if (existing.status !== 'CONFIRMED') {
        throw new ConflictError('CONFLICT', 'Reservation cannot be cancelled from current status.');
      }
    }

    // Deposit handling (payment-and-deposit-policy.md 4.2-4.4): one active AUTHORIZED hold per reservation.
    let depositResult: {
      paymentId: string;
      action: 'VOID' | 'CAPTURE_50' | 'CAPTURE_100';
      amounts: Awaited<ReturnType<typeof enqueueDepositAction>>;
    } | null = null;
    if (body.status === 'NO_SHOW' && body.depositAction && body.depositAction !== 'CAPTURE_100') {
      throw new ValidationError('NO_SHOW always uses depositAction CAPTURE_100.', {
        field: 'depositAction',
      });
    }
    if (body.status !== 'CONFIRMED' && existing.depositStatus === 'AUTHORIZED') {
      const payment = await findActiveAuthorizedPayment(tx, existing.id);
      if (payment?.authorizationId) {
        const policyRate = calcCancelPenaltyRate(existing.reservedDate, todayKst);
        const policyAction = defaultDepositAction(policyRate);
        const action = body.status === 'NO_SHOW' ? 'CAPTURE_100' : (body.depositAction ?? policyAction);
        if (body.status === 'CANCELLED' && body.depositAction && policyRate > 0 && !body.reason?.trim()) {
          throw new ValidationError('reason is required when choosing depositAction within the penalty window.', {
            field: 'reason',
          });
        }
        const captureReason =
          body.status === 'NO_SHOW'
            ? 'NO_SHOW'
            : action !== policyAction
              ? 'ADMIN_MANUAL'
              : action === 'CAPTURE_50'
                ? 'LATE_CANCEL_50'
                : 'LATE_CANCEL_100';
        const amounts = await enqueueDepositAction(tx, {
          reservationId: existing.id,
          branchId: existing.branchId,
          payment,
          action,
          captureReason,
          notifyOnVoid: 'DEPOSIT_VOIDED',
          now,
          reviveDead: true,
        });
        await writeActivityLog(tx, {
          actorType: 'ADMIN',
          actorId: principal.id,
          actorEmail: principal.email,
          actorName: principal.name,
          ip: ip ?? null,
          action: action === 'VOID' ? 'PAYMENT_VOID' : 'PAYMENT_CAPTURE',
          targetType: 'PAYMENT',
          targetId: payment.id,
          targetSummary: `${existing.reservationCode} / $${amounts.penaltyAmountUsd.toFixed(2)} of $${payment.authorizedAmount} USD (${action})`,
          changes: { depositAction: action, penaltyRate: amounts.penaltyRate, captureReason },
          details: body.reason ?? null,
        });
        depositResult = { paymentId: payment.id, action, amounts };
      }
    } else if (
      body.depositAction &&
      body.status !== 'CONFIRMED' &&
      !['NA', 'PENDING', 'AUTHORIZED', 'CARD_SAVED', 'AUTH_FAILED', 'DEPOSIT_PENDING'].includes(existing.depositStatus)
    ) {
      throw new ConflictError('CONFLICT', `Deposit is already ${existing.depositStatus}.`, {
        reason: 'INVALID_DEPOSIT_STATE',
      });
    }

    const updatedRows = await tx
      .update(reservations)
      .set({
        status: body.status,
        cancelledAt: body.status === 'CANCELLED' ? now : body.status === 'CONFIRMED' ? null : existing.cancelledAt,
        cancelReason:
          body.status === 'CANCELLED'
            ? (body.reason?.trim() || 'ADMIN_CANCELLED')
            : body.status === 'CONFIRMED'
              ? null
              : existing.cancelReason,
        noShowAt:
          body.status === 'NO_SHOW' ? now : body.status === 'CONFIRMED' ? null : existing.noShowAt,
        transferRequestedAt: null,
        version: existing.version + 1,
        updatedAt: now,
      })
      .where(and(eq(reservations.id, existing.id), eq(reservations.version, body.version)))
      .returning({ id: reservations.id });

    if (!updatedRows.length) {
      throw new ConflictError('VERSION_CONFLICT', 'Reservation version conflict.');
    }

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: body.status === 'CANCELLED' ? 'RESERVATION_CANCEL' : 'RESERVATION_STATUS_CHANGE',
      targetType: 'RESERVATION',
      targetId: existing.id,
      targetSummary: `${existing.reservationCode} / ${existing.guestName} (${existing.pax})`,
      changes: {
        status: { before: existing.status, after: body.status },
        ...(depositResult ? { depositAction: depositResult.action } : {}),
      },
      details: body.reason ?? null,
    });

    if (body.status === 'CANCELLED') {
      await notifyReservation(tx, notifications, existing.id, {
        emailTemplate: 'BOOKING_CANCELLED',
        telegramTitle: '예약 취소',
        ...(depositResult ? depositResult.amounts : {}),
      });
    } else if (existing.status === 'CANCELLED') {
      // Customer already got a cancellation mail: tell them the booking is back.
      await notifyReservation(tx, notifications, existing.id, {
        emailTemplate: 'BOOKING_CONFIRMED',
        telegramTitle: '취소 복구',
        telegramEventType: 'BOOKING_RESTORED',
      });
    } else if (body.status === 'NO_SHOW') {
      // No customer mail for no-show itself (deposit capture mail is separate); staff channels only.
      await notifyReservation(tx, notifications, existing.id, {
        telegramTitle: '노쇼',
        telegramEventType: 'BOOKING_NO_SHOW',
      });
    }
    return depositResult;
  });

  // Status change is committed; PayPal runs now and process-outbox retries on failure.
  let depositProcessing: 'COMPLETED' | 'RETRYING' | undefined;
  if (deposit && notifications) {
    depositProcessing = await runDepositOutbox(
      notifications.outbox,
      deposit.paymentId,
      deposit.action === 'VOID' ? ['VOIDED'] : ['CAPTURED'],
    );
  }

  triggerOutbox(notifications);
  const detail = await getAdminReservationDetail(db, principal, reservationId);
  return depositProcessing ? { ...detail, depositProcessing } : detail;
}

// The guest answered a branch-change mail by staying (or staff gave up asking): drop the 변경 문의 중 marker.
// Idempotent; version is untouched like isRead, so an open edit form does not hit VERSION_CONFLICT.
export async function clearAdminTransferRequest(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  reservationId: string,
  ip?: string | null,
) {
  const [existing] = await db.select().from(reservations).where(eq(reservations.id, reservationId)).limit(1);
  if (!existing || !isStaffVisibleStatus(existing.status)) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, existing.branchId);

  const requestedAt = existing.transferRequestedAt;
  if (requestedAt) {
    await db.transaction(async (tx) => {
      await tx
        .update(reservations)
        .set({ transferRequestedAt: null, updatedAt: clock.now() })
        .where(eq(reservations.id, existing.id));
      await writeActivityLog(tx, {
        actorType: 'ADMIN',
        actorId: principal.id,
        actorEmail: principal.email,
        actorName: principal.name,
        ip: ip ?? null,
        action: 'RESERVATION_TRANSFER_REQUEST_CLEAR',
        targetType: 'RESERVATION',
        targetId: existing.id,
        targetSummary: `${existing.reservationCode} / ${existing.guestName} (${existing.pax})`,
        changes: { transferRequestedAt: { before: requestedAt.toISOString(), after: null } },
      });
    });
  }
  return getAdminReservationDetail(db, principal, reservationId);
}

export async function transferAdminReservation(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  reservationId: string,
  body: {
    version: number;
    targetBranchId: string;
    reservedDate?: string | undefined;
    slotTime?: string | undefined;
    pax?: number | undefined;
    allowOverbooking: boolean;
    reason: string;
  },
  ip?: string | null,
  notifications?: NotificationRuntimeConfig,
) {
  assertBranchAccess(principal, body.targetBranchId);
  const now = clock.now();

  const moved = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .limit(1);
    if (!existing || !isStaffVisibleStatus(existing.status)) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, existing.branchId);

    if (existing.branchId === body.targetBranchId) {
      throw new ValidationError('targetBranchId must differ from current branchId.', {
        field: 'targetBranchId',
      });
    }
    if (existing.status !== 'CONFIRMED') {
      throw new ConflictError('CONFLICT', 'Only CONFIRMED reservations can be transferred.');
    }
    if (existing.version !== body.version) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Reservation was modified by another user. Please refresh.',
        { currentVersion: existing.version },
      );
    }

    const [targetBranch] = await tx
      .select()
      .from(branches)
      .where(eq(branches.id, body.targetBranchId))
      .limit(1);
    if (!targetBranch) throw new NotFoundError('Target branch not found.');

    const nextDate = body.reservedDate ?? existing.reservedDate;
    const nextSlotSql = body.slotTime ? `${body.slotTime}:00` : existing.slotTime;
    const nextPax = body.pax ?? existing.pax;

    // A saved card waiting for its hold (CARD_SAVED) moves with the reservation like a hold does.
    const carriesDeposit = existing.depositStatus === 'AUTHORIZED' || existing.depositStatus === 'CARD_SAVED';
    // An owed deposit stays owed on the new reservation with the same deadline; it is re-requested there (new manage link).
    const owesDeposit = existing.depositStatus === 'DEPOSIT_PENDING' || existing.depositStatus === 'AUTH_FAILED';
    // AUTH_FAILED has no stored deadline: it follows the (new) visit date like before.
    const owedDueAt = existing.depositStatus === 'DEPOSIT_PENDING' ? owedDepositDeadline(existing) : null;
    const activePayment = carriesDeposit ? await findActiveAuthorizedPayment(tx, existing.id, existing.depositStatus as 'AUTHORIZED' | 'CARD_SAVED') : null;
    assertWithinAuthorizationValidity(activePayment, nextDate);

    await acquireAdvisoryLocks(tx, [
      slotLockKey(existing.branchId, existing.reservedDate, existing.slotTime),
      slotLockKey(targetBranch.id, nextDate, nextSlotSql),
    ]);

    await assertAdminSlotAllowed(tx, {
      branch: targetBranch,
      reservedDate: nextDate,
      slotTimeSql: nextSlotSql,
      pax: nextPax,
      allowOverbooking: body.allowOverbooking,
      now,
    });

    let created: { id: string; reservationCode: string } | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateReservationCode();
      const rows = await tx
        .insert(reservations)
        .values({
          reservationCode: code,
          branchId: targetBranch.id,
          reservedDate: nextDate,
          slotTime: nextSlotSql,
          reservedAt: kstDateTimeToUtc(nextDate, nextSlotSql),
          pax: nextPax,
          guestName: existing.guestName,
          guestEmail: existing.guestEmail,
          guestPhone: existing.guestPhone,
          guestCountryCode: existing.guestCountryCode,
          notes: existing.notes,
          promoText: existing.promoText,
          internalNotes: existing.internalNotes,
          privateNotes: existing.privateNotes,
          status: 'CONFIRMED',
          depositStatus: carriesDeposit || owesDeposit ? existing.depositStatus : 'NA',
          depositAmount: carriesDeposit || owesDeposit ? existing.depositAmount : '0',
          depositDueAt: owedDueAt,
          createdByAdminId: principal.id,
          policyVersion: existing.policyVersion,
          policyAgreedAt: existing.policyAgreedAt,
          transferredFromReservationId: existing.id,
        })
        .onConflictDoNothing({ target: reservations.reservationCode })
        .returning({ id: reservations.id, reservationCode: reservations.reservationCode });
      if (rows[0]) {
        created = rows[0];
        break;
      }
    }
    if (!created) throw new Error('Failed to generate unique reservation code.');

    const cancelled = await tx
      .update(reservations)
      .set({
        status: 'CANCELLED',
        cancelReason: 'BRANCH_TRANSFER',
        cancelledAt: now,
        depositStatus:
          carriesDeposit ? 'TRANSFERRED' : existing.depositStatus,
        transferredToReservationId: created.id,
        transferRequestedAt: null,
        version: existing.version + 1,
        updatedAt: now,
      })
      .where(and(eq(reservations.id, existing.id), eq(reservations.version, body.version)))
      .returning({ id: reservations.id });

    if (!cancelled.length) {
      throw new ConflictError('VERSION_CONFLICT', 'Reservation version conflict.');
    }

    // A refused hold moves too, so the new reservation keeps its "stopped for our error" flag (no auto-cancel then).
    if (existing.depositStatus === 'AUTH_FAILED') {
      await tx
        .update(reservationPayments)
        .set({ reservationId: created.id, updatedAt: now })
        .where(and(eq(reservationPayments.reservationId, existing.id), eq(reservationPayments.status, 'FAILED')));
    }
    // Move the hold as-is to the new reservation (no PayPal call); pending re-auth orders die (policy 3.5).
    if (activePayment) {
      await tx
        .update(reservationPayments)
        .set({ reservationId: created.id, updatedAt: now })
        .where(eq(reservationPayments.id, activePayment.id));
    }
    // Settlement follows the visit: legacy charges go to the new reservation and branch.
    await tx
      .update(legacyReservationPayments)
      .set({ reservationId: created.id, branchId: targetBranch.id, updatedAt: now })
      .where(eq(legacyReservationPayments.reservationId, existing.id));
    await tx
      .update(reservationPayments)
      .set({ status: 'EXPIRED', pendingExpiresAt: null, updatedAt: now })
      .where(
        and(
          eq(reservationPayments.reservationId, existing.id),
          eq(reservationPayments.paymentKind, 'INCREMENTAL'),
          eq(reservationPayments.status, 'CREATED'),
        ),
      );
    await cancelUnsentStaffRequestMails(tx, existing.id, now);

    const diff = {
      branchId: { before: existing.branchId, after: targetBranch.id },
      reservedDate: { before: existing.reservedDate, after: nextDate },
      slotTime: { before: toHHMM(existing.slotTime), after: toHHMM(nextSlotSql) },
      pax: { before: existing.pax, after: nextPax },
      fromReservationId: existing.id,
      toReservationId: created.id,
    };

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: 'RESERVATION_TRANSFER',
      targetType: 'RESERVATION',
      targetId: existing.id,
      targetSummary: `${existing.reservationCode} → ${created.reservationCode}`,
      changes: diff,
      details: body.reason,
    });
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: 'RESERVATION_TRANSFER',
      targetType: 'RESERVATION',
      targetId: created.id,
      targetSummary: `${created.reservationCode} ← ${existing.reservationCode}`,
      changes: diff,
      details: body.reason,
    });

    const [fromBranch] = await tx
      .select()
      .from(branches)
      .where(eq(branches.id, existing.branchId))
      .limit(1);

    // One customer mail (new reservation), [취소]/[신규] to each branch channel, one HQ [지점 이동].
    const from = fromBranch!.nameI18n.ko;
    const to = targetBranch.nameI18n.ko;
    const telegramEventType = 'BOOKING_TRANSFERRED';
    await notifyReservation(tx, notifications, created.id, {
      emailTemplate: 'BOOKING_TRANSFERRED',
      sendTelegram: false,
    });
    await notifyReservation(tx, notifications, existing.id, {
      telegramTitle: '예약 취소',
      telegramTargets: ['BRANCH'],
      telegramEventType,
      extraTelegramLine: `사유: ${to}으로 이동`,
    });
    await notifyReservation(tx, notifications, created.id, {
      telegramTitle: '신규 예약',
      telegramTargets: ['BRANCH'],
      telegramEventType,
      extraTelegramLine: `${from}에서 이동`,
    });
    const hqChanges = [
      `지점 ${from} → ${to}`,
      `이전 예약번호 ${existing.reservationCode}`,
      ...(diff.reservedDate.before !== diff.reservedDate.after
        ? [`날짜 ${diff.reservedDate.before} → ${diff.reservedDate.after}`]
        : []),
      ...(diff.slotTime.before !== diff.slotTime.after
        ? [`시간 ${diff.slotTime.before} → ${diff.slotTime.after}`]
        : []),
      ...(diff.pax.before !== diff.pax.after ? [`인원 ${diff.pax.before} → ${diff.pax.after}`] : []),
    ];
    await notifyReservation(tx, notifications, created.id, {
      telegramTitle: '지점 이동',
      telegramTargets: ['HQ'],
      telegramEventType,
      extraTelegramLine: `변경 내역: ${hqChanges.join(', ')}`,
    });
    if (owedDueAt) await requestDeposit(tx, notifications, { id: created.id, guestEmail: existing.guestEmail, depositDueAt: owedDueAt }, now);
    // A refused hold the guest still has to pay again: the same notice with the new manage link.
    if (existing.depositStatus === 'AUTH_FAILED') {
      const [stopped] = await tx
        .select({ id: reservationPayments.id })
        .from(reservationPayments)
        .where(and(eq(reservationPayments.reservationId, created.id), sql`${reservationPayments.rawPayload}->>'holdRetryStopped' = 'true'`))
        .limit(1);
      if (!stopped) await notifyReservation(tx, notifications, created.id, { emailTemplate: 'DEPOSIT_AUTH_FAILED', sendTelegram: false });
    }
    return { id: created.id };
  });
  triggerOutbox(notifications);

  return getAdminReservationDetail(db, principal, moved.id);
}

// Payment rows that mean money is held or was taken and kept (reservation-api.md 6.13): staff void/refund first.
const DELETE_BLOCKING_PAYMENTS: Record<string, string> = {
  AUTHORIZED: 'DEPOSIT_HELD',
  CARD_SAVED: 'DEPOSIT_HELD',
  VOID_PENDING: 'DEPOSIT_HELD',
  CAPTURED: 'DEPOSIT_CAPTURED',
  PARTIALLY_REFUNDED: 'DEPOSIT_CAPTURED',
};

// DELETE /admin/reservations/:id (ADMIN): hard delete, e.g. test bookings, so they leave lists and statistics.
// Silent: no guest mail, no Telegram. The audit row keeps no guest PII; earlier audit rows are masked.
export async function deleteAdminReservation(
  db: Db,
  clock: ClockPort,
  principal: AdminPrincipal,
  reservationId: string,
  ip?: string | null,
): Promise<{ branchId: string }> {
  const now = clock.now();
  return db.transaction(async (tx) => {
    // Before the row locks: a confirmation holds this one while it references the payment rows.
    await acquireAdvisoryLocks(tx, [SETTLEMENT_LOCK_KEY]);
    const [existing] = await tx.select().from(reservations).where(eq(reservations.id, reservationId)).limit(1).for('update');
    if (!existing || !isStaffVisibleStatus(existing.status)) throw new NotFoundError('Reservation not found.');
    assertBranchAccess(principal, existing.branchId);

    const pays = await tx
      .select()
      .from(reservationPayments)
      .where(eq(reservationPayments.reservationId, existing.id))
      .for('update');
    for (const p of pays) {
      let reason = DELETE_BLOCKING_PAYMENTS[p.status];
      if (reason === 'DEPOSIT_CAPTURED' && p.provider === 'legacy_squarespace') reason = 'LEGACY_REFUND_REQUIRED';
      // The guest may be paying right now (pax increase / legacy deposit checkout).
      if (p.status === 'CREATED' && p.pendingExpiresAt && p.pendingExpiresAt > now) reason = 'CHECKOUT_IN_PROGRESS';
      if (reason) {
        throw new ConflictError('CONFLICT', 'Reservation cannot be deleted while a deposit is held, kept or being paid.', {
          reason,
          paymentStatus: p.status,
        });
      }
    }
    for (const p of pays) await assertNoDepositJobInProgress(tx, p.id);
    const unsettled = await findUnsettledPayment(tx, pays.filter((p) => p.capturedAmount != null).map((p) => p.id));
    if (unsettled) {
      throw new ConflictError('CONFLICT', 'Reservation cannot be deleted before its payment is settled with the branch.', {
        reason: 'SETTLEMENT_PENDING',
        paymentStatus: pays.find((p) => p.id === unsettled)!.status,
      });
    }

    await maskReservationActivityLogs(tx, [existing], pays.map((p) => p.id));
    // A branch transfer links two rows: keep the other one, drop its pointer.
    await tx
      .update(reservations)
      .set({ transferredFromReservationId: null })
      .where(eq(reservations.transferredFromReservationId, existing.id));
    await tx
      .update(reservations)
      .set({ transferredToReservationId: null })
      .where(eq(reservations.transferredToReservationId, existing.id));
    await deleteReservationRows(tx, [existing.id]);

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      ip: ip ?? null,
      action: 'RESERVATION_DELETE',
      targetType: 'RESERVATION',
      targetId: existing.id,
      targetSummary: `${existing.reservationCode} / ${existing.reservedDate} ${toHHMM(existing.slotTime)} (${existing.pax})`,
      changes: {
        reservationCode: existing.reservationCode,
        branchId: existing.branchId,
        reservedDate: existing.reservedDate,
        slotTime: toHHMM(existing.slotTime),
        pax: existing.pax,
        status: existing.status,
        depositStatus: existing.depositStatus,
        // Payment evidence outlives the rows (security-rbac-and-privacy-policy.md 4.3): ids, amounts, status only.
        payments: pays.map((p) => ({
          provider: p.provider,
          paymentKind: p.paymentKind,
          status: p.status,
          currency: p.currency,
          authorizedAmount: p.authorizedAmount,
          capturedAmount: p.capturedAmount,
          refundedAmount: p.refundedAmount,
          orderId: p.orderId,
          authorizationId: p.authorizationId,
          captureId: p.captureId,
          refundId: p.refundId,
          createdAt: p.createdAt.toISOString(),
        })),
      },
    });
    return { branchId: existing.branchId };
  });
}
