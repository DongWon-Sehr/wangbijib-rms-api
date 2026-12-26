import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, min, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../infra/db/client.js';
import {
  emailLogs,
  outboxJobs,
  telegramChannels,
  telegramLogs,
  type OutboxJobType,
  type TelegramTargetType,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { ExternalProviderError, type EmailProviderPort } from '../../ports/email.port.js';
import { safeErrorLog, safeErrorText } from '../../infra/logger/safe-error.js';
import { consoleLinkLine, escapeHtml } from './templates.js';
import type { TelegramNotifierPort } from '../../ports/telegram.port.js';

export interface EmailOutboxPayload {
  to: string;
  subject: string;
  html: string;
  systemTemplateCode?: string | null;
  templateId?: string | null;
  branchId?: string | null;
  tags?: string[];
}

export interface TelegramOutboxPayload {
  targetType: TelegramTargetType;
  chatId: string;
  targetLabel?: string;
  eventType: string;
  text: string;
  parseMode?: 'HTML';
  branchId?: string | null;
}

export interface OutboxDeps {
  db: Db;
  email: EmailProviderPort;
  telegram: TelegramNotifierPort;
  eventBus: AppEventBus;
  clock: ClockPort;
  logger?: FastifyBaseLogger;
  /** Appends a console reservation link to alerts that pass a reservationId. */
  consoleOrigin?: string;
  paymentJobHandler?: (job: typeof outboxJobs.$inferSelect) => Promise<void>;
  /** DEV chat (TELEGRAM_CHAT_ID_TEST) for technical alerts; empty → 시스템알림 (ALERT). */
  devChatId?: string | undefined;
  /** APP_ENV; 'prod' prefixes DEV-chat alerts with [PROD]. */
  appEnv?: string;
}

const MAX_ATTEMPTS = 8;
// One job makes at most a few provider calls of PROVIDER_TIMEOUT_MS (15 s) each, so 120 s covers one job. A batch runs
// its jobs one by one, so each job's lock is renewed right before it runs (see processOutboxBatch).
const JOB_LOCK_MS = 120_000;
const ERROR_TEXT_MAX = 8192;

// Full provider error for email/telegram logs and outbox last_error, capped with an explicit marker.
export function providerErrorText(err: unknown): string {
  const msg = safeErrorText(err);
  return msg.length > ERROR_TEXT_MAX
    ? `${msg.slice(0, ERROR_TEXT_MAX)}…[truncated ${msg.length - ERROR_TEXT_MAX} chars]`
    : msg;
}

function computeBackoffMs(attempts: number): number {
  // 1m, 2m, 4m, 8m, 16m, 32m, capped at 60m
  return Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

// Mail HTML is rendered at enqueue: when the owed deposit changes, unsent payment-request mails (deposit request, legacy import,
// refused-hold notice, deposit-change notice) still show the old amount, so they are closed (DONE + reason, never sent). payment-and-deposit-policy.md 3.4.0
export async function cancelUnsentDepositMails(
  tx: Pick<Db, 'update'>,
  reservationId: string,
  reason: 'Cancelled: deposit amount changed' | 'Cancelled: deposit no longer required',
  now: Date,
): Promise<number> {
  const closed = await tx
    .update(outboxJobs)
    .set({ status: 'DONE', lastError: reason, updatedAt: now })
    .where(
      and(
        eq(outboxJobs.reservationId, reservationId),
        eq(outboxJobs.status, 'PENDING'),
        or(
          like(outboxJobs.requestKey, `deposit-request:${reservationId}%`),
          eq(outboxJobs.requestKey, `legacy-deposit-pending:${reservationId}`),
          sql`${outboxJobs.payloadJson}->>'systemTemplateCode' in ('DEPOSIT_AUTH_FAILED', 'DEPOSIT_AMOUNT_CHANGED')`,
        ),
      ),
    )
    .returning({ id: outboxJobs.id });
  return closed.length;
}

// A staff party-increase request ended (replaced by a new size, expired, moved away): its unsent mail (PAX_INCREASE_REQUESTED, or
// DEPOSIT_AMOUNT_CHANGED for an owed deposit) still asks for the old size and amount, so it is closed like the above (3.4.0).
export async function cancelUnsentStaffRequestMails(tx: Pick<Db, 'update'>, reservationId: string, now: Date): Promise<number> {
  const closed = await tx
    .update(outboxJobs)
    .set({ status: 'DONE', lastError: 'Cancelled: staff request ended', updatedAt: now })
    .where(
      and(
        eq(outboxJobs.reservationId, reservationId),
        eq(outboxJobs.status, 'PENDING'),
        or(
          like(outboxJobs.requestKey, `deposit-amount-changed:${reservationId}:%`),
          like(outboxJobs.requestKey, `pax-increase-request:${reservationId}:%`),
        ),
      ),
    )
    .returning({ id: outboxJobs.id });
  return closed.length;
}

export async function enqueueOutboxJob(
  dbOrTx: Pick<Db, 'insert'>,
  input: {
    jobType: OutboxJobType;
    reservationId?: string | null;
    paymentId?: string | null;
    payload: Record<string, unknown>;
    requestKey?: string;
    nextAttemptAt?: Date;
    // Staff pressed the deposit button again: a DEAD job with this request key runs again (payment policy 6.4).
    reviveDead?: boolean;
  },
): Promise<string> {
  const id = randomUUID();
  const requestKey = input.requestKey ?? `${input.jobType.toLowerCase()}:${id}`;
  const insert = dbOrTx.insert(outboxJobs).values({
    id,
    jobType: input.jobType,
    reservationId: input.reservationId ?? null,
    paymentId: input.paymentId ?? null,
    payloadJson: input.payload,
    requestKey,
    status: 'PENDING',
    ...(input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
  });
  if (!input.reviveDead) {
    await insert.onConflictDoNothing({ target: outboxJobs.requestKey });
    return id;
  }
  const at = input.nextAttemptAt ?? sql`now()`;
  await insert.onConflictDoUpdate({
    target: outboxJobs.requestKey,
    set: {
      status: 'PENDING',
      attempts: 0,
      lockedUntil: null,
      lastError: null,
      nextAttemptAt: at,
      updatedAt: at,
      // New provider idempotency key: Stripe replays a stored error for a reused key. The handler checks the
      // provider state first on such a re-run, so an earlier call that did succeed is converged, not repeated.
      payloadJson: { ...input.payload, providerRequestId: `${requestKey}:${id}` },
    },
    setWhere: eq(outboxJobs.status, 'DEAD'),
  });
  return id;
}

type AlertDeps = Pick<OutboxDeps, 'db' | 'telegram' | 'clock' | 'consoleOrigin' | 'devChatId' | 'appEnv'>;

// 시스템알림 (admin-facing operations alert): telegram_channels ALERT, falling back to HQ.
export async function sendSystemAlertTelegram(
  deps: AlertDeps,
  eventType: string,
  text: string,
  parseMode?: 'HTML',
  reservationId?: string | null,
): Promise<void> {
  await sendAlertTelegram(deps, 'ALERT', eventType, text, parseMode, reservationId);
}

// DEV chat (developer-facing technical alert): TELEGRAM_CHAT_ID_TEST. Without it the alert goes to 시스템알림 so it is
// never lost. Non-prod's DevGuard adapter already sends everything to that chat with [DEV]; prod marks it [PROD].
export async function sendDevAlertTelegram(
  deps: AlertDeps,
  eventType: string,
  text: string,
  parseMode?: 'HTML',
  reservationId?: string | null,
): Promise<void> {
  if (!deps.devChatId) return sendSystemAlertTelegram(deps, eventType, text, parseMode, reservationId);
  await sendAlertTelegram(deps, 'DEV', eventType, deps.appEnv === 'prod' ? `[PROD] ${text}` : text, parseMode, reservationId);
}

async function sendAlertTelegram(
  deps: AlertDeps,
  target: 'ALERT' | 'DEV',
  eventType: string,
  text: string,
  parseMode?: 'HTML',
  reservationId?: string | null,
): Promise<void> {
  if (reservationId && deps.consoleOrigin) {
    // Plain-text callers get escaped so the link can be sent as Telegram HTML.
    if (parseMode !== 'HTML') text = escapeHtml(text);
    parseMode = 'HTML';
    text += `\n\n${consoleLinkLine(`${deps.consoleOrigin.replace(/\/$/, '')}/reservations/${reservationId}`)}`;
  }
  try {
    let targetChat: string | null = deps.devChatId ?? null;
    if (target === 'ALERT') {
      const channels = await deps.db.select().from(telegramChannels);
      const alertChat = channels.find((c) => c.code === 'ALERT')?.chatId ?? null;
      const hqChat = channels.find((c) => c.code === 'HQ')?.chatId ?? null;
      targetChat = alertChat ?? hqChat;
    }
    if (!targetChat) return;

    const now = deps.clock.now();
    try {
      const res = await deps.telegram.sendMessage({
        chatId: targetChat,
        text,
        ...(parseMode ? { parseMode } : {}),
        targetLabel: target,
      });
      await deps.db.insert(telegramLogs).values({
        reservationId: null,
        targetType: target,
        chatId: targetChat,
        eventType,
        status: res.skipped ? 'SKIPPED' : 'SENT',
        sentAt: res.skipped ? null : now,
      });
    } catch (err) {
      await deps.db.insert(telegramLogs).values({
        reservationId: null,
        targetType: target,
        chatId: targetChat,
        eventType,
        status: 'FAILED',
        errorMessage: providerErrorText(err),
      });
    }
  } catch {
    // Alert dispatch must never throw back into caller
  }
}

async function runSingleJob(job: typeof outboxJobs.$inferSelect, deps: OutboxDeps): Promise<void> {
  const now = deps.clock.now();

  if (job.jobType === 'EMAIL_SEND') {
    const p = job.payloadJson as unknown as EmailOutboxPayload;
    try {
      const res = await deps.email.sendEmail({
        to: p.to,
        subject: p.subject,
        html: p.html,
        ...(p.tags ? { tags: p.tags } : {}),
      });
      await deps.db.insert(emailLogs).values({
        reservationId: job.reservationId,
        templateId: p.templateId ?? null,
        systemTemplateCode: p.systemTemplateCode ?? null,
        recipientEmail: p.to.trim().toLowerCase(),
        subject: p.subject,
        provider: res.provider,
        providerMessageId: res.providerMessageId,
        status: 'SENT',
        sentAt: now,
      });
      return;
    } catch (err) {
      await deps.db.insert(emailLogs).values({
        reservationId: job.reservationId,
        templateId: p.templateId ?? null,
        systemTemplateCode: p.systemTemplateCode ?? null,
        recipientEmail: p.to.trim().toLowerCase(),
        subject: p.subject,
        provider: 'brevo',
        status: 'FAILED',
        errorMessage: providerErrorText(err),
      });
      if (p.branchId) {
        deps.eventBus.emit({
          type: 'NOTIFICATION_CHANGED',
          branchId: p.branchId,
          reservationId: job.reservationId,
          occurredAt: now.toISOString(),
        });
      }
      throw err;
    }
  }

  if (job.jobType === 'TELEGRAM_SEND') {
    const p = job.payloadJson as unknown as TelegramOutboxPayload;
    try {
      const res = await deps.telegram.sendMessage({
        chatId: p.chatId,
        text: p.text,
        ...(p.parseMode ? { parseMode: p.parseMode } : {}),
        ...(p.targetLabel ? { targetLabel: p.targetLabel } : {}),
      });
      await deps.db.insert(telegramLogs).values({
        reservationId: job.reservationId,
        targetType: p.targetType,
        chatId: p.chatId,
        eventType: p.eventType,
        status: res.skipped ? 'SKIPPED' : 'SENT',
        sentAt: res.skipped ? null : now,
      });
      return;
    } catch (err) {
      await deps.db.insert(telegramLogs).values({
        reservationId: job.reservationId,
        targetType: p.targetType,
        chatId: p.chatId,
        eventType: p.eventType,
        status: 'FAILED',
        errorMessage: providerErrorText(err),
      });
      if (p.branchId) {
        deps.eventBus.emit({
          type: 'NOTIFICATION_CHANGED',
          branchId: p.branchId,
          reservationId: job.reservationId,
          occurredAt: now.toISOString(),
        });
      }
      throw err;
    }
  }

  if (deps.paymentJobHandler) {
    await deps.paymentJobHandler(job);
    return;
  }

  throw new ExternalProviderError(`No handler registered for jobType ${job.jobType}`, 400, true);
}

// `only` scopes an inline run to one payment/reservation so a backlog of other due jobs can't starve it.
export async function processOutboxBatch(
  deps: OutboxDeps,
  batchSize = 20,
  only?: { paymentId?: string; reservationId?: string },
): Promise<number> {
  const now = deps.clock.now();
  const nowIso = now.toISOString();
  const lockUntil = new Date(now.getTime() + JOB_LOCK_MS);

  // Claim due jobs atomically with SKIP LOCKED
  const claimed = await deps.db.transaction(async (tx) => {
    const res = await tx.execute<typeof outboxJobs.$inferSelect>(sql`
      SELECT id, job_type AS "jobType", reservation_id AS "reservationId",
             payment_id AS "paymentId", payload_json AS "payloadJson",
             request_key AS "requestKey", status, attempts,
             next_attempt_at AS "nextAttemptAt", locked_until AS "lockedUntil",
             last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM outbox_jobs
      WHERE status IN ('PENDING', 'RUNNING')
        AND next_attempt_at <= ${nowIso}::timestamptz
        AND (locked_until IS NULL OR locked_until < ${nowIso}::timestamptz)
        ${only?.paymentId ? sql`AND payment_id = ${only.paymentId}` : sql``}
        ${only?.reservationId ? sql`AND reservation_id = ${only.reservationId}` : sql``}
      ORDER BY next_attempt_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);
    const rows = [...res];
    if (!rows.length) return [];

    for (const row of rows) {
      await tx
        .update(outboxJobs)
        .set({
          status: 'RUNNING',
          attempts: row.attempts + 1,
          lockedUntil: lockUntil,
          updatedAt: now,
        })
        .where(eq(outboxJobs.id, row.id));
    }
    return rows.map((r) => ({ ...r, attempts: r.attempts + 1 }));
  });

  for (const job of claimed) {
    // Renew the claim for this job only if it is still ours: a slow batch's later jobs may have been reclaimed by
    // another batch after the first lock ran out, and must not run twice.
    const startAt = deps.clock.now();
    const [own] = await deps.db
      .update(outboxJobs)
      .set({ lockedUntil: new Date(startAt.getTime() + JOB_LOCK_MS), updatedAt: startAt })
      .where(and(eq(outboxJobs.id, job.id), eq(outboxJobs.status, 'RUNNING'), eq(outboxJobs.lockedUntil, lockUntil)))
      .returning({ id: outboxJobs.id });
    if (!own) continue;
    try {
      await runSingleJob(job, deps);
      await deps.db
        .update(outboxJobs)
        .set({ status: 'DONE', lockedUntil: null, lastError: null, updatedAt: deps.clock.now() })
        .where(eq(outboxJobs.id, job.id));
    } catch (err) {
      const msg = providerErrorText(err);
      const permanent = err instanceof ExternalProviderError && err.permanent;
      const dead = permanent || job.attempts >= MAX_ATTEMPTS;
      const nextAttemptAt = new Date(deps.clock.now().getTime() + computeBackoffMs(job.attempts));

      await deps.db
        .update(outboxJobs)
        .set({
          status: dead ? 'DEAD' : 'PENDING',
          lockedUntil: null,
          nextAttemptAt,
          lastError: msg,
          updatedAt: deps.clock.now(),
        })
        .where(eq(outboxJobs.id, job.id));

      deps.logger?.warn({ jobId: job.id, jobType: job.jobType, dead, err: msg }, 'outbox job failed');

      // Every DEAD job alerts, TELEGRAM_SEND included. The alert is a direct send (never an outbox job) that
      // swallows its own failure, so a broken bot cannot loop alerts back into the outbox.
      if (dead) {
        await sendDevAlertTelegram(
          deps,
          'OUTBOX_JOB_DEAD',
          `[배치] 알림 발송 작업 - 최종 실패\n작업: ${job.jobType}\nID: ${job.id}\n사유: ${msg.slice(0, 500)}`, // Telegram caps a message at 4096 chars
        );
      }
    }
  }

  return claimed.length;
}

export function triggerOutboxImmediate(deps: OutboxDeps): void {
  void processOutboxBatch(deps, 10).catch((err) => {
    deps.logger?.error({ err: safeErrorLog(err) }, 'immediate outbox processing failed');
  });
}

// Earliest TELEGRAM_SEND job per reservation, input for deriveTelegramStatus() (policy 3.2).
export async function loadFirstTelegramJobAt(
  db: Pick<Db, 'select'>,
  reservationIds: string[],
): Promise<Map<string, Date>> {
  if (!reservationIds.length) return new Map();
  const rows = await db
    .select({ reservationId: outboxJobs.reservationId, at: min(outboxJobs.createdAt) })
    .from(outboxJobs)
    .where(and(eq(outboxJobs.jobType, 'TELEGRAM_SEND'), inArray(outboxJobs.reservationId, reservationIds)))
    .groupBy(outboxJobs.reservationId);
  return new Map(rows.flatMap((r) => (r.reservationId && r.at ? [[r.reservationId, r.at] as const] : [])));
}
