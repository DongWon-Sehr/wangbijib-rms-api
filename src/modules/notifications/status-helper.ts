import type { EmailLogStatus, TelegramLogStatus, TelegramTargetType } from '../../infra/db/schema/index.js';

export type DerivedEmailBounceStatus = 'NONE' | 'BOUNCED' | 'CORRECTED';
export type DerivedTelegramStatus = 'PENDING' | 'SENT' | 'PARTIAL_FAILED' | 'FAILED' | 'SKIPPED';

export interface EmailLogLite {
  recipientEmail: string;
  status: EmailLogStatus;
  createdAt: Date;
}

export interface TelegramLogLite {
  targetType: TelegramTargetType;
  status: TelegramLogStatus;
  sentAt: Date | null;
  createdAt: Date;
}

// Derived bounce status from email_logs (notification-and-template-policy.md 5.2).
export function deriveEmailBounceStatus(
  currentGuestEmail: string,
  logs: EmailLogLite[],
): DerivedEmailBounceStatus {
  if (!logs.length) return 'NONE';
  const currentNorm = currentGuestEmail.trim().toLowerCase();
  const sorted = [...logs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const latestCurrent = sorted.find((l) => l.recipientEmail.trim().toLowerCase() === currentNorm);
  if (latestCurrent?.status === 'BOUNCED') return 'BOUNCED';

  const hasPreviousBounce = sorted.some(
    (l) => l.recipientEmail.trim().toLowerCase() !== currentNorm && l.status === 'BOUNCED',
  );
  if (hasPreviousBounce) return 'CORRECTED';
  return 'NONE';
}

// Derived telegram status from latest BRANCH/HQ logs (notification-and-template-policy.md 3.2).
// firstTelegramJobAt: earliest TELEGRAM_SEND outbox job of the reservation (null = no target was ever enqueued).
export function deriveTelegramStatus(
  logs: TelegramLogLite[],
  firstTelegramJobAt: Date | null,
  now: Date,
): { status: DerivedTelegramStatus; lastSentAt: string | null } {
  const relevant = logs.filter((l) => l.targetType === 'BRANCH' || l.targetType === 'HQ');
  if (!relevant.length) {
    // No logs: no enqueued target → SKIPPED; enqueued but unprocessed → PENDING for 1 minute, then FAILED.
    let status: DerivedTelegramStatus = 'SKIPPED';
    if (firstTelegramJobAt) {
      status = now.getTime() - firstTelegramJobAt.getTime() <= 60_000 ? 'PENDING' : 'FAILED';
    }
    return { status, lastSentAt: null };
  }

  let latestSent: Date | null = null;
  for (const l of relevant) {
    if (l.sentAt && (!latestSent || l.sentAt > latestSent)) {
      latestSent = l.sentAt;
    }
  }

  // Latest log per targetType (BRANCH / HQ)
  const latestByTarget = new Map<TelegramTargetType, TelegramLogLite>();
  for (const l of relevant) {
    const prev = latestByTarget.get(l.targetType);
    if (!prev || l.createdAt > prev.createdAt) {
      latestByTarget.set(l.targetType, l);
    }
  }

  const statuses = [...latestByTarget.values()].map((l) => l.status);
  const sentCount = statuses.filter((s) => s === 'SENT').length;
  const failedCount = statuses.filter((s) => s === 'FAILED').length;

  let status: DerivedTelegramStatus;
  if (failedCount > 0 && sentCount > 0) status = 'PARTIAL_FAILED';
  else if (failedCount > 0) status = 'FAILED';
  else if (sentCount > 0) status = 'SENT';
  else status = 'SKIPPED';

  return {
    status,
    lastSentAt: latestSent ? latestSent.toISOString() : null,
  };
}
