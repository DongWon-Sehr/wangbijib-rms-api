import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { signatureFor } from './signature.js';
import type { Db } from '../../infra/db/client.js';
import {
  activityLogs,
  adminUsers,
  branches,
  emailLogs,
  mailTemplates,
  notificationDismissals,
  outboxJobs,
  reservationPayments,
  reservationReads,
  reservations,
  STAFF_VISIBLE_STATUSES,
  telegramChannels,
  telegramLogs,
  webhookEvents,
  type TelegramTargetType,
  type WebhookProvider,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../infra/http/errors.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { acquireAdvisoryLocks } from '../../infra/lock/advisory-lock.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess, hasRole } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import { normalizeGuestEmail } from '../reservations/policy.js';
import { assertNoOtherActiveReservation, customerLockKeys } from '../reservations/repo.js';
import { deadlineForDisplay, owedDepositDeadline, savedCardHoldAt } from '../payments/policy.js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../../config/constants.js';
import { toHHMM } from '../slots/policy.js';
import {
  enqueueOutboxJob,
  loadFirstTelegramJobAt,
  providerErrorText,
  sendSystemAlertTelegram,
  type OutboxDeps,
} from './outbox.js';
import { deriveEmailBounceStatus, deriveTelegramStatus } from './status-helper.js';
import {
  changedRows,
  formatDateEn,
  formatReservationTelegramText,
  type TelegramTitle,
  formatTime12,
  renderSystemEmail,
  renderVariables,
  wrapBrandEmailHtml,
  brandLogoUrl,
  type ChangeRow,
  type SystemEmailTemplateCode,
  type TemplateContext,
} from './templates.js';

export interface NotificationRuntimeConfig {
  /** Runs hold-saved-cards now instead of at its next 5-minute tick (set where the scheduler runs). */
  holdSavedCardsNow?: () => void;
  manageTokenSecret: string;
  bookingOrigin: string;
  consoleOrigin: string;
  outbox: OutboxDeps;
}

/** The automatic mail's mail_templates row (seeded by the migrate step); null only if the seed is missing. */
/**
 * The automatic mail's template, or null when the row is missing or the mail is turned off in the console
 * (mail_templates.is_active): callers skip the mail on null. `includeInactive` is for sends an admin asks for.
 */
export async function loadSystemTemplate(
  db: Pick<Db, 'select'>,
  code: SystemEmailTemplateCode,
  opts: { includeInactive?: boolean } = {},
): Promise<{ subject: string; bodyHtml: string; signatureHtml: string } | null> {
  const [row] = await db
    .select({ subject: mailTemplates.subject, bodyHtml: mailTemplates.bodyHtml, isActive: mailTemplates.isActive })
    .from(mailTemplates)
    .where(eq(mailTemplates.systemCode, code))
    .limit(1);
  return row && (row.isActive || opts.includeInactive)
    ? { subject: row.subject, bodyHtml: row.bodyHtml, signatureHtml: await signatureFor(db, row.bodyHtml) }
    : null;
}

/** Admin-triggered sends fail loudly when the automatic mail row is missing. */
async function requireSystemTemplate(db: Pick<Db, 'select'>, code: SystemEmailTemplateCode) {
  const tpl = await loadSystemTemplate(db, code, { includeInactive: true });
  if (!tpl) throw new NotFoundError(`Mail template ${code} is missing (run the migrate step).`);
  return tpl;
}

function buildManageUrl(bookingOrigin: string, secret: string, reservationId: string, version: number): string {
  const token = issueManageToken(secret, reservationId, version);
  return `${bookingOrigin.replace(/\/$/, '')}/r/${token}`;
}

/** Guest-visible fields a change can touch (mail is English, policy 4.1); internal memos never go to the guest. */
export function mailChangeRows(
  before: typeof reservations.$inferSelect,
  after: typeof reservations.$inferSelect,
): ChangeRow[] {
  const when = (r: typeof before) => `${formatDateEn(r.reservedDate)} · ${formatTime12(toHHMM(r.slotTime))}`;
  const deposit = (r: typeof before) => (Number(r.depositAmount) > 0 ? `$${Number(r.depositAmount).toFixed(0)} USD` : '');
  return changedRows([
    { label: 'Date & Time', before: when(before), after: when(after) },
    { label: 'Guests', before: String(before.pax), after: String(after.pax) },
    { label: 'Name', before: before.guestName, after: after.guestName },
    { label: 'Phone', before: before.guestPhone, after: after.guestPhone },
    { label: 'Special Request', before: before.notes ?? '', after: after.notes ?? '' },
    { label: 'Deposit', before: deposit(before), after: deposit(after) },
  ]);
}

// Call with the domain transaction (transactional outbox, policy 3.1); the caller runs
// triggerOutboxImmediate(cfg.outbox) after commit.
export async function enqueueReservationEventNotifications(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig,
  input: {
    reservation: typeof reservations.$inferSelect;
    branch: typeof branches.$inferSelect;
    emailTemplate?: SystemEmailTemplateCode;
    telegramTitle?: TelegramTitle;
    extraTelegramLine?: string | null;
    sendTelegram?: boolean;
    telegramTargets?: Array<'BRANCH' | 'HQ'>;
    telegramEventType?: string;
    penaltyRate?: number;
    penaltyAmountUsd?: number;
    releaseAmountUsd?: number;
    /** [변경]: the row before the change; mail [[change_summary]] and Telegram strike-through compare against it. */
    previous?: typeof reservations.$inferSelect;
    /** Outbox request key for the mail: a second enqueue with the same key is dropped (send once per reservation). */
    emailRequestKey?: string;
  },
): Promise<void> {
  const { reservation, branch, previous } = input;
  const slotTime = toHHMM(reservation.slotTime);
  const manageUrl = buildManageUrl(
    cfg.bookingOrigin,
    cfg.manageTokenSecret,
    reservation.id,
    reservation.manageTokenVersion,
  );

  if (input.emailTemplate) {
    const ctx: TemplateContext = {
      customerName: reservation.guestName,
      pax: reservation.pax,
      reservationCode: reservation.reservationCode,
      reservationDate: formatDateEn(reservation.reservedDate),
      reservationTime: formatTime12(slotTime),
      branchNameEn: branch.nameI18n.en,
      branchAddress: branch.address,
      branchGoogleLink: branch.googleMapLink,
      promo: reservation.promoText,
      depositAmountUsd: Number(reservation.depositAmount),
      depositStatus: reservation.depositStatus,
      depositHoldAt: savedCardHoldAt(reservation.reservedDate),
      depositDueAt: owedDepositDeadline(reservation),
      cancelReason: reservation.cancelReason,
      ...(input.penaltyRate !== undefined ? { penaltyRate: input.penaltyRate } : {}),
      ...(input.penaltyAmountUsd !== undefined ? { penaltyAmountUsd: input.penaltyAmountUsd } : {}),
      ...(input.releaseAmountUsd !== undefined ? { releaseAmountUsd: input.releaseAmountUsd } : {}),
      manageUrl,
      logoUrl: brandLogoUrl(),
      bookingUrl: cfg.bookingOrigin,
      notes: reservation.notes,
      ...(previous ? { changes: mailChangeRows(previous, reservation) } : {}),
    };
    const template = await loadSystemTemplate(db, input.emailTemplate);
    // Never fail the domain transaction over a missing or turned-off template: skip the mail and log it instead.
    if (!template) cfg.outbox.logger?.warn({ code: input.emailTemplate }, 'automatic mail template missing or turned off; mail skipped');
    const rendered = template && renderSystemEmail(input.emailTemplate, ctx, template);
    if (rendered) await enqueueOutboxJob(db, {
      jobType: 'EMAIL_SEND',
      reservationId: reservation.id,
      ...(input.emailRequestKey ? { requestKey: input.emailRequestKey } : {}),
      payload: {
        to: reservation.guestEmail,
        subject: rendered.subject,
        html: rendered.html,
        systemTemplateCode: input.emailTemplate,
        branchId: reservation.branchId,
        tags: [input.emailTemplate],
      },
    });
  }

  if (input.sendTelegram !== false && input.telegramTitle) {
    const text = formatReservationTelegramText({
      title: input.telegramTitle,
      branchNameKo: branch.nameI18n.ko,
      reservationCode: reservation.reservationCode,
      reservedDate: reservation.reservedDate,
      slotTime,
      pax: reservation.pax,
      guestName: reservation.guestName,
      guestPhone: reservation.guestPhone,
      depositStatus: reservation.depositStatus,
      depositAmountUsd: Number(reservation.depositAmount),
      capturedAmountUsd: await loadCapturedUsd(db, reservation.id, reservation.depositStatus),
      notes: reservation.notes,
      internalNotes: reservation.internalNotes,
      promoText: reservation.promoText,
      extraLine: input.extraTelegramLine ?? null,
      consoleUrl: `${cfg.consoleOrigin.replace(/\/$/, '')}/reservations/${reservation.id}`,
      ...(previous
        ? {
            previous: {
              reservedDate: previous.reservedDate,
              slotTime: toHHMM(previous.slotTime),
              pax: previous.pax,
              guestName: previous.guestName,
              guestPhone: previous.guestPhone,
              depositStatus: previous.depositStatus,
              depositAmountUsd: Number(previous.depositAmount),
              notes: previous.notes,
              internalNotes: previous.internalNotes,
            },
          }
        : {}),
    });

    const eventType = input.telegramEventType ?? input.emailTemplate ?? 'BOOKING_UPDATED';
    const targets = input.telegramTargets ?? ['BRANCH', 'HQ'];
    const channels = await db.select().from(telegramChannels);
    const hqChatId = channels.find((c) => c.code === 'HQ')?.chatId ?? null;

    if (branch.telegramChatId && targets.includes('BRANCH')) {
      await enqueueOutboxJob(db, {
        jobType: 'TELEGRAM_SEND',
        reservationId: reservation.id,
        payload: {
          targetType: 'BRANCH',
          chatId: branch.telegramChatId,
          targetLabel: `BRANCH(${branch.nameI18n.ko})`,
          eventType,
          text,
          parseMode: 'HTML',
          branchId: reservation.branchId,
        },
      });
    }
    if (hqChatId && targets.includes('HQ')) {
      await enqueueOutboxJob(db, {
        jobType: 'TELEGRAM_SEND',
        reservationId: reservation.id,
        payload: {
          targetType: 'HQ',
          chatId: hqChatId,
          targetLabel: 'HQ',
          eventType,
          text,
          parseMode: 'HTML',
          branchId: reservation.branchId,
        },
      });
    }
  }
}

// An owed deposit was lowered while its payment-request mail was still unsent (closed by cancelUnsentDepositMails): the guest was
// never asked, so the original request (by deposit status) goes out with the new amount. Not when a request already reached
// them: a decrease sends no new deposit mail (payment-and-deposit-policy.md 3.4.0). Call with the closed-mail count.
export async function resendUnsentDepositRequest(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig,
  reservationId: string,
  closedMails: number,
  now: Date,
): Promise<void> {
  if (closedMails === 0) return;
  const [sent] = await db
    .select({ id: outboxJobs.id })
    .from(outboxJobs)
    .where(
      and(
        eq(outboxJobs.reservationId, reservationId),
        sql`${outboxJobs.payloadJson}->>'systemTemplateCode' in ('DEPOSIT_REQUESTED', 'DEPOSIT_AUTH_FAILED', 'DEPOSIT_AMOUNT_CHANGED')`,
        sql`${outboxJobs.status} <> 'PENDING'`,
        sql`coalesce(${outboxJobs.lastError}, '') not like 'Cancelled:%'`,
      ),
    )
    .limit(1);
  if (sent) return;
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) return;
  const failed = row.reservation.depositStatus === 'AUTH_FAILED';
  await enqueueReservationEventNotifications(db, cfg, {
    ...row,
    emailTemplate: failed ? 'DEPOSIT_AUTH_FAILED' : 'DEPOSIT_REQUESTED',
    // `deposit-request:<id>%` so a later decrease closes this one too (cancelUnsentDepositMails).
    emailRequestKey: failed ? `deposit-auth-failed-resend:${reservationId}:${now.getTime()}` : `deposit-request:${reservationId}:resend:${now.getTime()}`,
    sendTelegram: false,
  });
}

// The card company refused the capture (payment policy 4.6.0): branch + 통합 예약알림 message, no guest mail.
// Call inside the transaction that marks CAPTURE_DECLINED; the caller triggers the outbox after commit.
export async function enqueueCaptureDeclinedNotifications(
  db: Pick<Db, 'select' | 'insert'>,
  cfg: NotificationRuntimeConfig,
  reservationId: string,
  amountUsd: number,
): Promise<void> {
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!row) return;
  await enqueueReservationEventNotifications(db, cfg, {
    ...row,
    telegramTitle: '예약금 매입 거절',
    telegramEventType: 'CAPTURE_DECLINED',
    extraTelegramLine: `카드사가 매입을 거절해 $${amountUsd.toFixed(2)} USD 를 청구하지 못했습니다. 재청구할 수 없습니다.`,
  });
}

export async function getNotificationCounts(db: Db, principal: AdminPrincipal, clock: ClockPort) {
  const items = await collectNotificationItems(db, principal, clock, {});
  const counts = { bouncedEmails: 0, failedTelegram: 0, unpaidDeposits: 0, pendingApprovalUsers: 0 };
  for (const it of items) counts[it.category] += 1;
  return { totalBadgeCount: items.length, counts };
}

export interface NotificationItem {
  id: string;
  category: 'bouncedEmails' | 'failedTelegram' | 'unpaidDeposits' | 'pendingApprovalUsers';
  reservationId: string | null;
  reservationCode: string | null;
  branchId: string | null;
  branchNameKo: string | null;
  summary: string;
  occurredAt: string;
}

export async function listNotificationItems(
  db: Db,
  principal: AdminPrincipal,
  clock: ClockPort,
  opts: {
    category?: NotificationItem['category'];
    limit: number;
  },
): Promise<NotificationItem[]> {
  const items = await collectNotificationItems(db, principal, clock, { ...opts, reservationLimit: 100 });
  return items.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, opts.limit);
}

// Bell items for this admin, minus the ones they dismissed or cleared (counts and items share this, so they agree).
async function collectNotificationItems(
  db: Db,
  principal: AdminPrincipal,
  clock: ClockPort,
  opts: { category?: NotificationItem['category']; reservationLimit?: number },
): Promise<NotificationItem[]> {
  const items: NotificationItem[] = [];
  const allowedBranches = principal.branchIds;
  const now = clock.now();
  const kstDate = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);

  if (allowedBranches.length) {
    if (opts.category !== 'pendingApprovalUsers') {
      const resRows = await db
        .select({
          reservation: reservations,
          branchNameI18n: branches.nameI18n,
        })
        .from(reservations)
        .innerJoin(branches, eq(branches.id, reservations.branchId))
        .where(
          and(
            inArray(reservations.branchId, allowedBranches),
            gte(reservations.reservedDate, kstDate),
            eq(reservations.status, 'CONFIRMED'),
          ),
        )
        .orderBy(desc(reservations.updatedAt))
        .limit(opts.reservationLimit ?? Number.MAX_SAFE_INTEGER);

      const ids = resRows.map((r) => r.reservation.id);
      if (ids.length) {
        const wantTg = !opts.category || opts.category === 'failedTelegram';
        const depIds =
          !opts.category || opts.category === 'unpaidDeposits'
            ? resRows.filter((r) => r.reservation.depositStatus === 'DEPOSIT_PENDING' || r.reservation.depositStatus === 'AUTH_FAILED').map((r) => r.reservation.id)
            : [];
        const [eLogs, tLogs, tgJobAt, legacyMails, failedPays] = await Promise.all([
          !opts.category || opts.category === 'bouncedEmails'
            ? db.select().from(emailLogs).where(inArray(emailLogs.reservationId, ids))
            : Promise.resolve([]),
          wantTg ? db.select().from(telegramLogs).where(inArray(telegramLogs.reservationId, ids)) : Promise.resolve([]),
          wantTg ? loadFirstTelegramJobAt(db, ids) : Promise.resolve(new Map<string, Date>()),
          depIds.length
            ? db
                .select({ key: outboxJobs.requestKey, at: outboxJobs.createdAt })
                .from(outboxJobs)
                .where(inArray(outboxJobs.requestKey, depIds.map((id) => `legacy-deposit-pending:${id}`)))
            : Promise.resolve([]),
          depIds.length
            ? db
                .select({ reservationId: reservationPayments.reservationId, at: reservationPayments.updatedAt, raw: reservationPayments.rawPayload })
                .from(reservationPayments)
                .where(and(inArray(reservationPayments.reservationId, depIds), eq(reservationPayments.status, 'FAILED')))
                .orderBy(desc(reservationPayments.updatedAt))
            : Promise.resolve([]),
        ]);
        const legacyMailAt = new Map(legacyMails.map((m) => [m.key.slice('legacy-deposit-pending:'.length), m.at]));

        for (const r of resRows) {
          const bName = r.branchNameI18n.ko ?? r.branchNameI18n.en;
          if (!opts.category || opts.category === 'bouncedEmails') {
            const logs = eLogs.filter((l) => l.reservationId === r.reservation.id);
            if (deriveEmailBounceStatus(r.reservation.guestEmail, logs) === 'BOUNCED') {
              const latest = logs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
              items.push({
                id: `bounce:${r.reservation.id}`,
                category: 'bouncedEmails',
                reservationId: r.reservation.id,
                reservationCode: r.reservation.reservationCode,
                branchId: r.reservation.branchId,
                branchNameKo: bName,
                summary: `이메일 반송 — ${r.reservation.guestName} (${r.reservation.guestEmail})`,
                occurredAt: (latest?.bouncedAt ?? latest?.createdAt ?? r.reservation.updatedAt).toISOString(),
              });
            }
          }
          if (!opts.category || opts.category === 'failedTelegram') {
            const logs = tLogs.filter((l) => l.reservationId === r.reservation.id);
            const tg = deriveTelegramStatus(logs, tgJobAt.get(r.reservation.id) ?? null, now);
            if (tg.status === 'FAILED' || tg.status === 'PARTIAL_FAILED') {
              const latest = logs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
              items.push({
                id: `tg:${r.reservation.id}`,
                category: 'failedTelegram',
                reservationId: r.reservation.id,
                reservationCode: r.reservation.reservationCode,
                branchId: r.reservation.branchId,
                branchNameKo: bName,
                summary: `텔레그램 발송 실패 — ${r.reservation.reservationCode} (${r.reservation.guestName})`,
                occurredAt: (latest?.createdAt ?? r.reservation.updatedAt).toISOString(),
              });
            }
          }
          if (depIds.includes(r.reservation.id)) {
            const res = r.reservation;
            const pay = failedPays.find((p) => p.reservationId === res.id);
            const deadline = owedDepositDeadline(res);
            // Same rule as the auto-cancel job (payments/jobs.ts): a legacy row whose payment-link mail went out, or a
            // refused hold not stopped for our own provider error, is the guest's to pay until the deadline.
            const guestPays =
              now < deadline &&
              (res.depositStatus === 'DEPOSIT_PENDING'
                ? legacyMailAt.has(res.id) || !res.privateNotes?.includes(LEGACY_PRIVATE_NOTE_MARKER)
                : !failedPays.some((p) => p.reservationId === res.id && (p.raw as { holdRetryStopped?: boolean } | null)?.holdRetryStopped === true));
            // Shown like the guest mail (a 00:00 KST deadline reads as 23:59 the day before).
            const due = new Date(deadlineForDisplay(deadline).getTime() + 9 * 3600_000).toISOString();
            items.push({
              id: `deposit:${res.id}`,
              category: 'unpaidDeposits',
              reservationId: res.id,
              reservationCode: res.reservationCode,
              branchId: res.branchId,
              branchNameKo: bName,
              summary: guestPays
                ? `예약금 미결제 — ${res.reservationCode} (${res.guestName}) · 기한 ${due.slice(5, 7)}/${due.slice(8, 10)} ${due.slice(11, 16)} · 미결제 시 자동 취소`
                : `예약금 미결제 — ${res.reservationCode} (${res.guestName}) · 직원 연락 필요`,
              // When it became unpaid: the refused hold, the payment-link mail, else the legacy import (last update).
              occurredAt: (pay?.at ?? legacyMailAt.get(res.id) ?? res.updatedAt).toISOString(),
            });
          }
        }
      }
    }

  }

  // Same permission as POST /admin/users/:id/approve (ADMIN; super admin not required).
  if (hasRole(principal.role, 'ADMIN') && (!opts.category || opts.category === 'pendingApprovalUsers')) {
    const pending = await db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.approvalStatus, 'PENDING'))
      .orderBy(desc(adminUsers.createdAt));
    for (const u of pending) {
      items.push({
        id: `user:${u.id}`,
        category: 'pendingApprovalUsers',
        reservationId: null,
        reservationCode: null,
        branchId: null,
        branchNameKo: null,
        summary: `가입 승인 대기 — ${u.name} (${u.email})`,
        occurredAt: u.createdAt.toISOString(),
      });
    }
  }

  if (!items.length) return items;
  const [me] = await db
    .select({ clearedAt: adminUsers.notificationItemsClearedAt })
    .from(adminUsers)
    .where(eq(adminUsers.id, principal.id));
  const dismissed = new Map(
    (
      await db
        .select({ key: notificationDismissals.itemKey, at: notificationDismissals.dismissedAt })
        .from(notificationDismissals)
        .where(
          and(
            eq(notificationDismissals.userId, principal.id),
            inArray(notificationDismissals.itemKey, items.map((i) => i.id)),
          ),
        )
    ).map((d) => [d.key, d.at.getTime()]),
  );
  const clearedAt = me?.clearedAt?.getTime() ?? -Infinity;
  // An item that occurs again after the dismissal (a new bounce, a new failed send) shows again.
  return items.filter((i) => {
    const at = new Date(i.occurredAt).getTime();
    return at > clearedAt && at > (dismissed.get(i.id) ?? -Infinity);
  });
}

const FEED_ACTIONS = [
  'RESERVATION_CREATE',
  'RESERVATION_UPDATE',
  'RESERVATION_STATUS_CHANGE',
  'RESERVATION_CANCEL',
  'RESERVATION_TRANSFER',
] as const;

// Badge count stops here: the console shows `20+` above 20 without counting the whole history.
export const ACTIVITY_UNREAD_COUNT_CAP = 21;

export async function listActivityFeed(
  db: Db,
  principal: AdminPrincipal,
  opts: { limit: number; before?: string },
) {
  const [userRow] = await db
    .select({ clearedAt: adminUsers.activityFeedClearedAt })
    .from(adminUsers)
    .where(eq(adminUsers.id, principal.id))
    .limit(1);

  const conds = [
    inArray(activityLogs.action, [...FEED_ACTIONS]),
    // Dismissed or cleared by this admin (activity logs never change, so the id alone is enough).
    sql`NOT EXISTS (SELECT 1 FROM ${notificationDismissals} d WHERE d.user_id = ${principal.id} AND d.item_key = 'activity:' || ${activityLogs.id})`,
    // Branch scope in SQL (before the limit): reservations in my branches, or logs without a target.
    principal.branchIds.length
      ? or(isNull(activityLogs.targetId), inArray(reservations.branchId, principal.branchIds))!
      : isNull(activityLogs.targetId),
  ];
  if (userRow?.clearedAt) conds.push(gt(activityLogs.createdAt, userRow.clearedAt));

  // Unread = this admin has not opened the reservation since the event (reservation_reads.read_at < event).
  // Own actions, and logs the drawer cannot open (no target, deposit-pending hold), count as read.
  const unread = sql<boolean>`(${reservations.id} IS NOT NULL
    AND ${reservations.status} IN (${sql.join(STAFF_VISIBLE_STATUSES.map((st) => sql`${st}`), sql`, `)})
    AND ${activityLogs.actorId} IS DISTINCT FROM ${principal.id}::uuid
    AND NOT EXISTS (SELECT 1 FROM ${reservationReads} rr WHERE rr.user_id = ${principal.id}::uuid
      AND rr.reservation_id = ${reservations.id} AND rr.read_at >= ${activityLogs.createdAt}))`;
  // shortcut: target_id is text, so the join casts reservations.id (no PK index use); fine at this size, add a uuid column if logs grow large.
  const joinRes = sql`${reservations.id}::text = ${activityLogs.targetId}`;

  const rows = await db
    .select({ log: activityLogs, res: reservations, branchNameI18n: branches.nameI18n, unread })
    .from(activityLogs)
    .leftJoin(reservations, joinRes)
    .leftJoin(branches, eq(branches.id, reservations.branchId))
    .where(and(...conds, ...(opts.before ? [lt(activityLogs.createdAt, new Date(opts.before))] : [])))
    .orderBy(desc(activityLogs.createdAt))
    .limit(opts.limit);

  const [counted] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(
      db
        .select({ one: sql`1` })
        .from(activityLogs)
        .leftJoin(reservations, joinRes)
        .where(and(...conds, unread))
        .limit(ACTIVITY_UNREAD_COUNT_CAP)
        .as('u'),
    );
  const unreadCount = counted?.n ?? 0;

  const items = rows.map(({ log: l, res, branchNameI18n, unread: isUnread }) => {
    // A branch transfer reads as 취소 on the old reservation and 신규 on the new one (the branch channels' wording).
    const fromTransfer = l.changesJson.fromReservationId;
    const changeType =
      l.action === 'RESERVATION_CREATE' || (l.action === 'RESERVATION_TRANSFER' && fromTransfer !== l.targetId)
        ? ('CREATED' as const)
        : l.action === 'RESERVATION_CANCEL' || l.action === 'RESERVATION_TRANSFER'
          ? ('CANCELLED' as const)
          : ('UPDATED' as const);
    return {
      id: l.id,
      changeType,
      action: l.action,
      actorType: l.actorType,
      reservationId: l.targetId,
      reservationCode: res?.reservationCode ?? null,
      branchId: res?.branchId ?? null,
      branchNameKo: branchNameI18n ? (branchNameI18n.ko ?? branchNameI18n.en) : null,
      summary: l.targetSummary ?? l.details ?? l.action,
      occurredAt: l.createdAt.toISOString(),
      isRead: !isUnread,
    };
  });

  return { unreadCount, items };
}

// Dismiss one header item for this admin only (the underlying logs, users and reservations stay).
// itemId is the API item id: `bounce:` / `tg:` / `deposit:` / `user:` + uuid (bell) or an activity_logs id (feed).
// DB now(), not the app clock: item times (log created_at) come from the DB.
export async function dismissNotification(db: Db, principal: AdminPrincipal, itemKey: string): Promise<void> {
  await db
    .insert(notificationDismissals)
    .values({ userId: principal.id, itemKey })
    .onConflictDoUpdate({
      target: [notificationDismissals.userId, notificationDismissals.itemKey],
      set: { dismissedAt: sql`now()` },
    });
}

// Clear all: one per-admin timestamp; single dismissals it supersedes are dropped so the table stays small.
export async function clearNotifications(db: Db, principal: AdminPrincipal, feed: 'items' | 'activity'): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(adminUsers)
      .set(feed === 'items' ? { notificationItemsClearedAt: sql`now()` } : { activityFeedClearedAt: sql`now()` })
      .where(eq(adminUsers.id, principal.id));
    await tx
      .delete(notificationDismissals)
      .where(
        and(
          eq(notificationDismissals.userId, principal.id),
          feed === 'activity'
            ? sql`${notificationDismissals.itemKey} LIKE 'activity:%'`
            : sql`${notificationDismissals.itemKey} NOT LIKE 'activity:%'`,
        ),
      );
  });
}

export async function correctEmailAndResend(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  newEmailRaw: string,
  cfg: NotificationRuntimeConfig,
) {
  const newEmail = normalizeGuestEmail(newEmailRaw);
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);

  if (!row) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.reservation.branchId);

  const now = cfg.outbox.clock.now();
  const nextTokenVersion = row.reservation.manageTokenVersion + 1;
  const prevEmail = row.reservation.guestEmail;

  await db.transaction(async (tx) => {
    const r = row.reservation;
    // The corrected address may belong to a guest who already has an upcoming reservation.
    if (r.status === 'CONFIRMED' && r.reservedAt > now) {
      await acquireAdvisoryLocks(tx, customerLockKeys(newEmail, r.guestPhone));
      await assertNoOtherActiveReservation(tx, { email: newEmail, phone: r.guestPhone }, now, r.id);
    }
    await tx
      .update(reservations)
      .set({
        guestEmail: newEmail,
        manageTokenVersion: nextTokenVersion,
        version: r.version + 1,
        updatedAt: now,
      })
      .where(eq(reservations.id, reservationId));
  });

  const manageUrl = buildManageUrl(
    cfg.bookingOrigin,
    cfg.manageTokenSecret,
    reservationId,
    nextTokenVersion,
  );
  const template = await requireSystemTemplate(db, 'BOOKING_CONFIRMED');
  const rendered = renderSystemEmail('BOOKING_CONFIRMED', {
    customerName: row.reservation.guestName,
    pax: row.reservation.pax,
    reservationCode: row.reservation.reservationCode,
    reservationDate: formatDateEn(row.reservation.reservedDate),
    reservationTime: formatTime12(toHHMM(row.reservation.slotTime)),
    branchNameEn: row.branch.nameI18n.en,
    branchAddress: row.branch.address,
    branchGoogleLink: row.branch.googleMapLink,
    promo: row.reservation.promoText,
    depositAmountUsd: Number(row.reservation.depositAmount),
    depositStatus: row.reservation.depositStatus,
    depositHoldAt: savedCardHoldAt(row.reservation.reservedDate),
    depositDueAt: owedDepositDeadline(row.reservation),
    manageUrl,
    logoUrl: brandLogoUrl(),
      bookingUrl: cfg.bookingOrigin,
    notes: row.reservation.notes,
  }, template);

  let emailLogId: string;
  try {
    const sent = await cfg.outbox.email.sendEmail({
      to: newEmail,
      subject: rendered.subject,
      html: rendered.html,
      tags: ['BOOKING_CONFIRMED', 'EMAIL_CORRECT_RESEND'],
    });
    const [inserted] = await db
      .insert(emailLogs)
      .values({
        reservationId,
        systemTemplateCode: 'BOOKING_CONFIRMED',
        recipientEmail: newEmail,
        subject: rendered.subject,
        provider: sent.provider,
        providerMessageId: sent.providerMessageId,
        status: 'SENT',
        sentAt: now,
      })
      .returning({ id: emailLogs.id });
    emailLogId = inserted!.id;
  } catch (err) {
    const [inserted] = await db
      .insert(emailLogs)
      .values({
        reservationId,
        systemTemplateCode: 'BOOKING_CONFIRMED',
        recipientEmail: newEmail,
        subject: rendered.subject,
        provider: 'brevo',
        status: 'FAILED',
        errorMessage: providerErrorText(err),
      })
      .returning({ id: emailLogs.id });
    emailLogId = inserted!.id;
  }

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'EMAIL_CORRECT_RESEND',
    targetType: 'RESERVATION',
    targetId: reservationId,
    targetSummary: `${row.reservation.reservationCode} / ${row.reservation.guestName}`,
    changes: { guestEmail: { before: prevEmail, after: newEmail } },
  });

  cfg.outbox.eventBus.emit({
    type: 'NOTIFICATION_CHANGED',
    branchId: row.reservation.branchId,
    reservationId,
    occurredAt: now.toISOString(),
  });

  return {
    reservationId,
    guestEmail: newEmail,
    manageTokenRotated: true as const,
    emailLogId,
  };
}

export async function sendManualTemplateEmail(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  input: {
    templateId?: string;
    systemTemplate?: 'BOOKING_CONFIRMED';
    altBranchId?: string;
    variables?: { customNote?: string | undefined };
  },
  cfg: NotificationRuntimeConfig,
) {
  const hasTemplateId = Boolean(input.templateId);
  const hasSystem = Boolean(input.systemTemplate);
  if (hasTemplateId === hasSystem) {
    throw new ValidationError('Specify exactly one of templateId or systemTemplate.');
  }

  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);

  if (!row) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.reservation.branchId);

  const manageUrl = buildManageUrl(
    cfg.bookingOrigin,
    cfg.manageTokenSecret,
    reservationId,
    row.reservation.manageTokenVersion,
  );

  let altBranch: typeof branches.$inferSelect | null = null;
  if (input.altBranchId) {
    const [b] = await db
      .select()
      .from(branches)
      .where(eq(branches.id, input.altBranchId))
      .limit(1);
    if (!b) throw new ValidationError('altBranchId not found.', { field: 'altBranchId' });
    altBranch = b;
  }

  const ctx: TemplateContext = {
    customerName: row.reservation.guestName,
    pax: row.reservation.pax,
    reservationCode: row.reservation.reservationCode,
    reservationDate: formatDateEn(row.reservation.reservedDate),
    reservationTime: formatTime12(toHHMM(row.reservation.slotTime)),
    branchNameEn: row.branch.nameI18n.en,
    branchNameKo: row.branch.nameI18n.ko,
    branchAddress: row.branch.address,
    branchGoogleLink: row.branch.googleMapLink,
    promo: row.reservation.promoText,
    depositAmountUsd: Number(row.reservation.depositAmount),
    depositStatus: row.reservation.depositStatus,
    depositHoldAt: savedCardHoldAt(row.reservation.reservedDate),
    depositDueAt: owedDepositDeadline(row.reservation),
    manageUrl,
    logoUrl: brandLogoUrl(),
      bookingUrl: cfg.bookingOrigin,
    notes: row.reservation.notes,
    altBranchNameEn: altBranch?.nameI18n.en ?? null,
    altBranchAddress: altBranch?.address ?? null,
    altBranchGoogleLink: altBranch?.googleMapLink ?? null,
    customNote: input.variables?.customNote ?? null,
  };

  let subject: string;
  let html: string;
  let templateId: string | null = null;
  let systemTemplateCode: string | null = null;
  let loggedAltBranchId: string | null = null; // only for templates that use the alternative branch
  let asksBranchChange = false;

  if (input.systemTemplate === 'BOOKING_CONFIRMED') {
    const rendered = renderSystemEmail('BOOKING_CONFIRMED', ctx, await requireSystemTemplate(db, 'BOOKING_CONFIRMED'));
    subject = rendered.subject;
    html = rendered.html;
    systemTemplateCode = 'BOOKING_CONFIRMED';
  } else {
    const [tpl] = await db
      .select()
      .from(mailTemplates)
      .where(and(eq(mailTemplates.id, input.templateId!), isNull(mailTemplates.systemCode)))
      .limit(1);
    if (!tpl || !tpl.isActive) throw new NotFoundError('Mail template not found.');
    if (tpl.requiresAltBranch && !altBranch) {
      throw new ValidationError('This template requires altBranchId.', { field: 'altBranchId' });
    }
    if (tpl.requiresAltBranch) loggedAltBranchId = altBranch!.id;
    subject = renderVariables(tpl.subject, ctx, false);
    const body = renderVariables(tpl.bodyHtml, ctx, true, '', await signatureFor(db, tpl.bodyHtml));
    html = wrapBrandEmailHtml(subject, body, ctx.logoUrl);
    templateId = tpl.id;
    asksBranchChange = tpl.requiresAltBranch;
  }

  const now = cfg.outbox.clock.now();
  const sent = await cfg.outbox.email.sendEmail({
    to: row.reservation.guestEmail,
    subject,
    html,
  });

  const [inserted] = await db
    .insert(emailLogs)
    .values({
      reservationId,
      templateId,
      systemTemplateCode,
      altBranchId: loggedAltBranchId,
      recipientEmail: row.reservation.guestEmail,
      subject,
      provider: sent.provider,
      providerMessageId: sent.providerMessageId,
      status: 'SENT',
      sentAt: now,
    })
    .returning({ id: emailLogs.id });

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'EMAIL_SEND_TEMPLATE',
    targetType: 'RESERVATION',
    targetId: reservationId,
    targetSummary: `${row.reservation.reservationCode} / ${row.reservation.guestName}`,
    details: systemTemplateCode ? `system=${systemTemplateCode}` : `template=${templateId}${loggedAltBranchId ? ` alt=${loggedAltBranchId}` : ''}`,
  });

  // A branch-change mail keeps the reservation CONFIRMED and marks it 변경 문의 중 until the guest answers.
  if (asksBranchChange) {
    const marked = await db
      .update(reservations)
      .set({ transferRequestedAt: now, updatedAt: now })
      .where(and(eq(reservations.id, reservationId), eq(reservations.status, 'CONFIRMED')))
      .returning({ id: reservations.id });
    if (marked.length) {
      cfg.outbox.eventBus.emit({
        type: 'RESERVATION_CHANGED',
        branchId: row.reservation.branchId,
        reservationId,
        changeType: 'UPDATED',
        occurredAt: now.toISOString(),
      });
    }
  }

  return {
    reservationId,
    emailLogId: inserted!.id,
    recipientEmail: row.reservation.guestEmail,
    status: 'SENT' as const,
  };
}

// Every provider webhook (PayPal, Stripe, Brevo) runs through here: the event row is stored, then processed under its
// row lock. An event whose earlier attempt threw is still RECEIVED, so the provider's retry processes it again (the
// handler returned 500); a concurrent delivery of the same event waits for the lock and then sees it finished.
export async function processWebhookEventOnce(
  db: Db,
  event: { provider: WebhookProvider; externalEventId: string; eventType: string; payload: Record<string, unknown> },
  now: () => Date,
  process: () => Promise<boolean>,
): Promise<{ duplicate: boolean; processed: boolean }> {
  await db
    .insert(webhookEvents)
    .values({
      provider: event.provider,
      externalEventId: event.externalEventId,
      eventType: event.eventType,
      payloadJson: event.payload,
      status: 'RECEIVED',
    })
    .onConflictDoNothing({ target: [webhookEvents.provider, webhookEvents.externalEventId] });
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: webhookEvents.id, status: webhookEvents.status })
      .from(webhookEvents)
      .where(and(eq(webhookEvents.provider, event.provider), eq(webhookEvents.externalEventId, event.externalEventId)))
      .for('update');
    if (!row || row.status !== 'RECEIVED') return { duplicate: true, processed: false };
    // The work itself runs on other pooled connections (it has its own transactions); only the lock lives in tx.
    const processed = await process();
    await tx
      .update(webhookEvents)
      .set({ status: processed ? 'PROCESSED' : 'IGNORED', processedAt: now() })
      .where(eq(webhookEvents.id, row.id));
    return { duplicate: false, processed };
  });
}

export async function handleBrevoWebhook(
  db: Db,
  secretHeader: string | undefined,
  expectedSecret: string | undefined,
  payload: Record<string, unknown>,
  outboxDeps: OutboxDeps,
) {
  if (expectedSecret && secretHeader !== expectedSecret) {
    throw new UnauthorizedError('Invalid Brevo webhook secret.');
  }

  const eventType = String(payload.event ?? '');
  const messageId = payload['message-id'] != null ? String(payload['message-id']) : null;
  const email = payload.email != null ? String(payload.email).trim().toLowerCase() : null;
  const externalEventId = String(
    payload.id ?? `${eventType}:${messageId ?? email ?? 'unknown'}:${payload.ts_event ?? payload.date ?? ''}`,
  );

  return processWebhookEventOnce(
    db,
    { provider: 'brevo', externalEventId, eventType, payload },
    () => outboxDeps.clock.now(),
    () => applyBrevoEvent(db, eventType, messageId, email, payload, outboxDeps),
  );
}

async function applyBrevoEvent(
  db: Db,
  eventType: string,
  messageId: string | null,
  email: string | null,
  payload: Record<string, unknown>,
  outboxDeps: OutboxDeps,
): Promise<boolean> {
  const now = outboxDeps.clock.now();

  const bounceEvents = new Set(['hard_bounce', 'soft_bounce', 'blocked', 'invalid_email']);
  const isDelivered = eventType === 'delivered';
  const isBounce = bounceEvents.has(eventType);

  let matchedLog: typeof emailLogs.$inferSelect | undefined;
  if (messageId) {
    const [found] = await db
      .select()
      .from(emailLogs)
      .where(eq(emailLogs.providerMessageId, messageId))
      .limit(1);
    matchedLog = found;
  }
  if (!matchedLog && email) {
    const [found] = await db
      .select()
      .from(emailLogs)
      .where(eq(emailLogs.recipientEmail, email))
      .orderBy(desc(emailLogs.createdAt))
      .limit(1);
    matchedLog = found;
  }

  if (matchedLog && (isDelivered || isBounce)) {
    const reason = payload.reason != null ? providerErrorText(payload.reason) : eventType;
    await db
      .update(emailLogs)
      .set({
        status: isDelivered ? 'DELIVERED' : 'BOUNCED',
        ...(isBounce ? { bouncedAt: now, errorMessage: reason } : {}),
      })
      .where(eq(emailLogs.id, matchedLog.id));
    // Bounces change what staff see (이메일 오류); delivery receipts are per-mail noise and stay in email_logs only.
    if (isBounce) {
      await writeActivityLog(db, {
        actorType: 'WEBHOOK',
        action: 'EMAIL_BOUNCE',
        targetType: 'RESERVATION',
        targetId: matchedLog.reservationId,
        changes: { eventType, emailLogId: matchedLog.id },
        details: reason,
      });
    }

    if (matchedLog.reservationId) {
      const [res] = await db
        .select()
        .from(reservations)
        .where(eq(reservations.id, matchedLog.reservationId))
        .limit(1);

      if (res) {
        outboxDeps.eventBus.emit({
          type: 'NOTIFICATION_CHANGED',
          branchId: res.branchId,
          reservationId: res.id,
          occurredAt: now.toISOString(),
        });

        // Order-guard: only send the [예약] bounce alert if bounced email still matches current guestEmail
        if (isBounce && matchedLog.recipientEmail.toLowerCase() === res.guestEmail.toLowerCase()) {
          await sendSystemAlertTelegram(
            outboxDeps,
            'EMAIL_BOUNCED',
            `[예약] 고객 메일 - 반송\n예약번호: ${res.reservationCode}\n예약자: ${res.guestName}\n이메일: ${res.guestEmail}\n사유: ${reason}`,
            undefined,
            res.id,
          );
        }
      }
    }
  }

  return Boolean(matchedLog);
}

// Captured total for the "부분 승인 ($X 중 $Y)" telegram label; only looked up once a capture happened.
async function loadCapturedUsd(db: Pick<Db, 'select'>, reservationId: string, depositStatus: string): Promise<number | null> {
  if (depositStatus !== 'CAPTURED') return null;
  const [r] = await db
    .select({ total: sql<string | null>`sum(${reservationPayments.capturedAmount})` })
    .from(reservationPayments)
    .where(eq(reservationPayments.reservationId, reservationId));
  return r?.total != null ? Number(r.total) : null;
}
