import { and, desc, eq, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  activityLogs,
  adminUsers,
  branches,
  emailLogs,
  mailTemplates,
  reservationPayments,
  reservations,
  telegramChannels,
  telegramLogs,
  webhookEvents,
  type TelegramTargetType,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import {
  DomainError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../infra/http/errors.js';
import { issueManageToken } from '../../infra/http/manage-token.js';
import { acquireAdvisoryLocks } from '../../infra/lock/advisory-lock.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import { normalizeGuestEmail } from '../reservations/policy.js';
import { assertNoOtherActiveReservation, customerLockKeys } from '../reservations/repo.js';
import { savedCardHoldAt } from '../payments/policy.js';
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
): Promise<{ subject: string; bodyHtml: string } | null> {
  const [row] = await db
    .select({ subject: mailTemplates.subject, bodyHtml: mailTemplates.bodyHtml, isActive: mailTemplates.isActive })
    .from(mailTemplates)
    .where(eq(mailTemplates.systemCode, code))
    .limit(1);
  return row && (row.isActive || opts.includeInactive) ? { subject: row.subject, bodyHtml: row.bodyHtml } : null;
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
    { label: 'Date & Time (KST)', before: when(before), after: when(after) },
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
    telegramTag?: '[신규]' | '[변경]' | '[취소]' | '[노쇼]' | '[지점 이동]' | '[보증금]' | '[취소 복구]';
    extraTelegramLine?: string | null;
    sendTelegram?: boolean;
    telegramTargets?: Array<'BRANCH' | 'HQ'>;
    telegramEventType?: string;
    penaltyRate?: number;
    penaltyAmountUsd?: number;
    releaseAmountUsd?: number;
    /** [변경]: the row before the change; mail [[change_summary]] and Telegram strike-through compare against it. */
    previous?: typeof reservations.$inferSelect;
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
      depositAmountUsd: Number(reservation.depositAmount),
      depositStatus: reservation.depositStatus,
      depositHoldAt: savedCardHoldAt(reservation.reservedDate),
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

  if (input.sendTelegram !== false && input.telegramTag) {
    const text = formatReservationTelegramText({
      tag: input.telegramTag,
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

export async function getNotificationCounts(db: Db, principal: AdminPrincipal, clock: ClockPort) {
  const allowedBranches = principal.branchIds;
  const now = clock.now();
  const kstDate = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);

  let bouncedEmails = 0;
  let failedTelegram = 0;

  if (allowedBranches.length) {
    const recentRes = await db
      .select({
        id: reservations.id,
        guestEmail: reservations.guestEmail,
        createdAt: reservations.createdAt,
      })
      .from(reservations)
      .where(
        and(
          inArray(reservations.branchId, allowedBranches),
          gte(reservations.reservedDate, kstDate),
          eq(reservations.status, 'CONFIRMED'),
        ),
      );

    if (recentRes.length) {
      const ids = recentRes.map((r) => r.id);
      const [eLogs, tLogs, tgJobAt] = await Promise.all([
        db.select().from(emailLogs).where(inArray(emailLogs.reservationId, ids)),
        db.select().from(telegramLogs).where(inArray(telegramLogs.reservationId, ids)),
        loadFirstTelegramJobAt(db, ids),
      ]);

      const eByRes = new Map<string, typeof eLogs>();
      for (const l of eLogs) {
        if (!l.reservationId) continue;
        const arr = eByRes.get(l.reservationId) ?? [];
        arr.push(l);
        eByRes.set(l.reservationId, arr);
      }

      const tByRes = new Map<string, typeof tLogs>();
      for (const l of tLogs) {
        if (!l.reservationId) continue;
        const arr = tByRes.get(l.reservationId) ?? [];
        arr.push(l);
        tByRes.set(l.reservationId, arr);
      }

      for (const r of recentRes) {
        if (deriveEmailBounceStatus(r.guestEmail, eByRes.get(r.id) ?? []) === 'BOUNCED') {
          bouncedEmails += 1;
        }
        const tg = deriveTelegramStatus(tByRes.get(r.id) ?? [], tgJobAt.get(r.id) ?? null, now);
        if (tg.status === 'FAILED' || tg.status === 'PARTIAL_FAILED') {
          failedTelegram += 1;
        }
      }
    }

  }

  let pendingApprovalUsers = 0;
  if (principal.role === 'ADMIN') {
    const [{ cnt }] = (await db
      .select({ cnt: sql<number>`count(*)::int` })
      .from(adminUsers)
      .where(eq(adminUsers.approvalStatus, 'PENDING'))) as [{ cnt: number }];
    pendingApprovalUsers = cnt;
  }

  return {
    totalBadgeCount: bouncedEmails + failedTelegram + pendingApprovalUsers,
    counts: {
      bouncedEmails,
      failedTelegram,
      pendingApprovalUsers,
    },
  };
}

export interface NotificationItem {
  id: string;
  category: 'bouncedEmails' | 'failedTelegram' | 'pendingApprovalUsers';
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
  const items: NotificationItem[] = [];
  const allowedBranches = principal.branchIds;
  const now = clock.now();
  const kstDate = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);

  if (allowedBranches.length) {
    if (!opts.category || opts.category === 'bouncedEmails' || opts.category === 'failedTelegram') {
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
        .limit(100);

      const ids = resRows.map((r) => r.reservation.id);
      if (ids.length) {
        const wantTg = !opts.category || opts.category === 'failedTelegram';
        const [eLogs, tLogs, tgJobAt] = await Promise.all([
          !opts.category || opts.category === 'bouncedEmails'
            ? db.select().from(emailLogs).where(inArray(emailLogs.reservationId, ids))
            : Promise.resolve([]),
          wantTg ? db.select().from(telegramLogs).where(inArray(telegramLogs.reservationId, ids)) : Promise.resolve([]),
          wantTg ? loadFirstTelegramJobAt(db, ids) : Promise.resolve(new Map<string, Date>()),
        ]);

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
        }
      }
    }

  }

  if (principal.role === 'ADMIN' && (!opts.category || opts.category === 'pendingApprovalUsers')) {
    const pending = await db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.approvalStatus, 'PENDING'))
      .orderBy(desc(adminUsers.createdAt))
      .limit(opts.limit);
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

  return items
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
    .slice(0, opts.limit);
}

const FEED_ACTIONS = [
  'RESERVATION_CREATE',
  'RESERVATION_UPDATE',
  'RESERVATION_STATUS_CHANGE',
  'RESERVATION_CANCEL',
  'RESERVATION_TRANSFER',
] as const;

export async function listActivityFeed(
  db: Db,
  principal: AdminPrincipal,
  opts: { limit: number; before?: string },
) {
  const [userRow] = await db
    .select({ activityFeedSeenAt: adminUsers.activityFeedSeenAt })
    .from(adminUsers)
    .where(eq(adminUsers.id, principal.id))
    .limit(1);

  const conds = [inArray(activityLogs.action, [...FEED_ACTIONS])];
  if (opts.before) {
    conds.push(lt(activityLogs.createdAt, new Date(opts.before)));
  }

  const rawLogs = await db
    .select()
    .from(activityLogs)
    .where(and(...conds))
    .orderBy(desc(activityLogs.createdAt))
    .limit(opts.limit * 2);

  // Filter by branch permissions using target_id -> reservations
  const resIds = [...new Set(rawLogs.map((l) => l.targetId).filter((v): v is string => Boolean(v)))];
  const resMap = new Map<string, { reservationCode: string; branchId: string; branchNameKo: string }>();
  if (resIds.length && principal.branchIds.length) {
    const resRows = await db
      .select({
        id: reservations.id,
        reservationCode: reservations.reservationCode,
        branchId: reservations.branchId,
        branchNameI18n: branches.nameI18n,
      })
      .from(reservations)
      .innerJoin(branches, eq(branches.id, reservations.branchId))
      .where(
        and(
          inArray(reservations.id, resIds),
          inArray(reservations.branchId, principal.branchIds),
        ),
      );
    for (const r of resRows) {
      resMap.set(r.id, {
        reservationCode: r.reservationCode,
        branchId: r.branchId,
        branchNameKo: r.branchNameI18n.ko ?? r.branchNameI18n.en,
      });
    }
  }

  const seenAt = userRow?.activityFeedSeenAt ?? null;
  let unreadCount = 0;

  const items = rawLogs
    .filter((l) => !l.targetId || resMap.has(l.targetId))
    .slice(0, opts.limit)
    .map((l) => {
      if (!seenAt || l.createdAt > seenAt) unreadCount += 1;
      const meta = l.targetId ? resMap.get(l.targetId) : undefined;
      const changeType =
        l.action === 'RESERVATION_CREATE'
          ? ('CREATED' as const)
          : l.action === 'RESERVATION_CANCEL'
            ? ('CANCELLED' as const)
            : ('UPDATED' as const);
      return {
        id: l.id,
        changeType,
        action: l.action,
        actorType: l.actorType,
        reservationId: l.targetId,
        reservationCode: meta?.reservationCode ?? null,
        branchId: meta?.branchId ?? null,
        branchNameKo: meta?.branchNameKo ?? null,
        summary: l.targetSummary ?? l.details ?? l.action,
        occurredAt: l.createdAt.toISOString(),
      };
    });

  return { unreadCount, items };
}

export async function markActivityFeedSeen(
  db: Db,
  principal: AdminPrincipal,
  clock: ClockPort,
): Promise<void> {
  await db
    .update(adminUsers)
    .set({ activityFeedSeenAt: clock.now(), updatedAt: clock.now() })
    .where(eq(adminUsers.id, principal.id));
}

export async function resendTelegramNotification(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
  targets: Array<'BRANCH' | 'HQ'>,
  outboxDeps: OutboxDeps,
  consoleOrigin: string,
) {
  const [row] = await db
    .select({ reservation: reservations, branch: branches })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);

  if (!row) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.reservation.branchId);

  const uniqueTargets = [...new Set(targets)];
  if (!uniqueTargets.length) {
    throw new ValidationError('At least one target is required.');
  }

  // If BRANCH-only requested and branch chat_id is unset -> 400 VALIDATION_ERROR
  if (uniqueTargets.length === 1 && uniqueTargets[0] === 'BRANCH' && !row.branch.telegramChatId) {
    throw new ValidationError('Branch Telegram channel is not configured.', { field: 'targets' });
  }

  // 60s cooldown check based on latest telegram_logs for this reservation
  const now = outboxDeps.clock.now();
  const [latestLog] = await db
    .select()
    .from(telegramLogs)
    .where(eq(telegramLogs.reservationId, reservationId))
    .orderBy(desc(telegramLogs.createdAt))
    .limit(1);

  if (latestLog) {
    const elapsedSec = Math.floor((now.getTime() - latestLog.createdAt.getTime()) / 1000);
    if (elapsedSec < 60) {
      const retryAfter = 60 - elapsedSec;
      throw new DomainError(
        429,
        'RATE_LIMITED',
        `Telegram resend cooldown active. Retry in ${retryAfter}s.`,
        { retryAfter },
      );
    }
  }

  const channels = await db.select().from(telegramChannels);
  const hqChatId = channels.find((c) => c.code === 'HQ')?.chatId ?? null;

  const text = formatReservationTelegramText({
    tag: '[재발송]',
    branchNameKo: row.branch.nameI18n.ko,
    reservationCode: row.reservation.reservationCode,
    reservedDate: row.reservation.reservedDate,
    slotTime: toHHMM(row.reservation.slotTime),
    pax: row.reservation.pax,
    guestName: row.reservation.guestName,
    guestPhone: row.reservation.guestPhone,
    depositStatus: row.reservation.depositStatus,
    depositAmountUsd: Number(row.reservation.depositAmount),
    capturedAmountUsd: await loadCapturedUsd(db, reservationId, row.reservation.depositStatus),
    notes: row.reservation.notes,
    internalNotes: row.reservation.internalNotes,
    consoleUrl: `${consoleOrigin.replace(/\/$/, '')}/reservations/${reservationId}`,
  });

  const results: Array<{
    logId: string;
    target: 'BRANCH' | 'HQ';
    status: 'SENT' | 'FAILED' | 'SKIPPED';
    errorMessage: string | null;
  }> = [];

  for (const target of uniqueTargets) {
    const chatId = target === 'BRANCH' ? row.branch.telegramChatId : hqChatId;
    if (!chatId) {
      const [inserted] = await db
        .insert(telegramLogs)
        .values({
          reservationId,
          targetType: target,
          chatId: '',
          eventType: 'TELEGRAM_RESEND',
          status: 'SKIPPED',
          errorMessage: 'Channel chat_id is not configured',
          createdAt: now,
        })
        .returning({ id: telegramLogs.id });
      results.push({
        logId: inserted!.id,
        target,
        status: 'SKIPPED',
        errorMessage: 'Channel chat_id is not configured',
      });
      continue;
    }

    try {
      const res = await outboxDeps.telegram.sendMessage({
        chatId,
        text,
        parseMode: 'HTML',
        targetLabel: target === 'BRANCH' ? `BRANCH(${row.branch.nameI18n.ko})` : 'HQ',
      });
      const status = res.skipped ? 'SKIPPED' : 'SENT';
      const [inserted] = await db
        .insert(telegramLogs)
        .values({
          reservationId,
          targetType: target,
          chatId,
          eventType: 'TELEGRAM_RESEND',
          status,
          sentAt: status === 'SENT' ? now : null,
          createdAt: now,
        })
        .returning({ id: telegramLogs.id });
      results.push({ logId: inserted!.id, target, status, errorMessage: null });
    } catch (err) {
      const errMsg = providerErrorText(err);
      const [inserted] = await db
        .insert(telegramLogs)
        .values({
          reservationId,
          targetType: target,
          chatId,
          eventType: 'TELEGRAM_RESEND',
          status: 'FAILED',
          errorMessage: errMsg,
          createdAt: now,
        })
        .returning({ id: telegramLogs.id });
      results.push({ logId: inserted!.id, target, status: 'FAILED', errorMessage: errMsg });
    }
  }

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'TELEGRAM_RESEND',
    targetType: 'RESERVATION',
    targetId: reservationId,
    targetSummary: `${row.reservation.reservationCode} / ${row.reservation.guestName}`,
    details: `targets=${uniqueTargets.join(',')}`,
  });

  outboxDeps.eventBus.emit({
    type: 'NOTIFICATION_CHANGED',
    branchId: row.reservation.branchId,
    reservationId,
    occurredAt: now.toISOString(),
  });

  const allLogs = await db
    .select()
    .from(telegramLogs)
    .where(eq(telegramLogs.reservationId, reservationId));
  const derived = deriveTelegramStatus(allLogs, null, now); // resend always writes logs first

  return {
    reservationId,
    telegramStatus: derived.status,
    telegramLastSentAt: derived.lastSentAt,
    results,
  };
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
    depositAmountUsd: Number(row.reservation.depositAmount),
    depositStatus: row.reservation.depositStatus,
    depositHoldAt: savedCardHoldAt(row.reservation.reservedDate),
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
    depositAmountUsd: Number(row.reservation.depositAmount),
    depositStatus: row.reservation.depositStatus,
    depositHoldAt: savedCardHoldAt(row.reservation.reservedDate),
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
    subject = renderVariables(tpl.subject, ctx, false);
    const body = renderVariables(tpl.bodyHtml, ctx, true);
    html = wrapBrandEmailHtml(subject, body, ctx.logoUrl);
    templateId = tpl.id;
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
    details: systemTemplateCode ? `system=${systemTemplateCode}` : `template=${templateId}`,
  });

  return {
    reservationId,
    emailLogId: inserted!.id,
    recipientEmail: row.reservation.guestEmail,
    status: 'SENT' as const,
  };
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

  // Idempotent insert into webhook_events
  const inserted = await db
    .insert(webhookEvents)
    .values({
      provider: 'brevo',
      externalEventId,
      eventType,
      payloadJson: payload,
      status: 'RECEIVED',
    })
    .onConflictDoNothing({ target: [webhookEvents.provider, webhookEvents.externalEventId] })
    .returning({ id: webhookEvents.id });

  if (!inserted.length) {
    return { duplicate: true, processed: false };
  }

  const webhookId = inserted[0]!.id;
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

        // Order-guard: only send [업무] bounce alert if bounced email still matches current guestEmail
        if (isBounce && matchedLog.recipientEmail.toLowerCase() === res.guestEmail.toLowerCase()) {
          await sendSystemAlertTelegram(
            outboxDeps,
            'EMAIL_BOUNCED',
            `[업무] 이메일 반송 발생\n예약번호: ${res.reservationCode}\n예약자: ${res.guestName}\n이메일: ${res.guestEmail}\n사유: ${reason}`,
            undefined,
            res.id,
          );
        }
      }
    }
  }

  await db
    .update(webhookEvents)
    .set({ status: matchedLog ? 'PROCESSED' : 'IGNORED', processedAt: now })
    .where(eq(webhookEvents.id, webhookId));

  return { duplicate: false, processed: Boolean(matchedLog) };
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
