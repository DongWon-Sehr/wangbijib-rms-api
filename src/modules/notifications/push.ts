import { createECDH } from 'node:crypto';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import webpush from 'web-push';
import type { Db } from '../../infra/db/client.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import { activityLogs, adminSessions, adminUsers, branches, pushSubscriptions, reservations } from '../../infra/db/schema/index.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { loadBranchIds, type AdminPrincipal } from '../auth/session.js';
import { getNotificationCounts, listActivityFeed, listNotificationItems } from './service.js';
import { formatKoVisitDateTime, shortBranchName, telegramTitleEmoji, type TelegramTitle } from './templates.js';

export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

// Same as the console header: 예약 알림 count stops at 20 (the badge shows `20+`, an icon badge only a number).
const ACTIVITY_SHOWN = 20;
// One reservation change emits several events (reservation, payment, notification): push once after they settle.
export const PUSH_DEBOUNCE_MS = 1500;

const BELL_TITLES = {
  bouncedEmails: '이메일 반송',
  failedTelegram: '텔레그램 발송 실패',
  unpaidDeposits: '예약금 미결제',
  pendingApprovalUsers: '가입 승인 대기',
} as const;

// The Telegram title of the same event (command-service notifyReservation), from the feed log.
// A branch transfer is 예약 취소 on the old reservation and 신규 예약 on the new one, like the branch channels.
function activityTitle(action: string, changes: Record<string, unknown>, reservationId: string): TelegramTitle {
  if (action === 'RESERVATION_CREATE') return '신규 예약';
  if (action === 'RESERVATION_CANCEL') return '예약 취소';
  if (action === 'RESERVATION_TRANSFER') return changes.fromReservationId === reservationId ? '예약 취소' : '신규 예약';
  const status = changes.status as { before?: string; after?: string } | undefined;
  if (action === 'RESERVATION_STATUS_CHANGE' && status?.after === 'NO_SHOW') return '노쇼';
  if (action === 'RESERVATION_STATUS_CHANGE' && status?.before === 'CANCELLED') return '취소 복구';
  return '예약 변경';
}

// Push endpoints are browser push services only: the API POSTs to the stored URL, so nothing else is accepted.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

// A public key that is not the private key's pair makes every push service answer 403 (FCM and Apple alike).
export function vapidKeysMatch(cfg: PushConfig): boolean {
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(cfg.privateKey, 'base64url'));
    return ecdh.getPublicKey().toString('base64url') === cfg.publicKey;
  } catch {
    return false;
  }
}

interface Alert {
  title: string;
  body: string;
  reservationId: string | null;
  /** Feed alerts: the activity log, whose action (and status change) names the event like Telegram does. */
  logId?: string;
  action?: string;
  occurredAt: string;
}

// The header alerts of one admin newer than `since`, newest first, and the header total (bell + 예약 알림 unread).
async function loadAlerts(db: Db, clock: ClockPort, principal: AdminPrincipal) {
  const [counts, bell, activity] = await Promise.all([
    getNotificationCounts(db, principal, clock),
    listNotificationItems(db, principal, clock, { limit: 5 }),
    listActivityFeed(db, principal, { limit: 5 }),
  ]);
  const alerts: Alert[] = [
    ...bell.map((i) => ({
      title: BELL_TITLES[i.category],
      body: i.summary,
      reservationId: i.reservationId,
      occurredAt: i.occurredAt,
    })),
    // Own actions and already opened reservations are read: they never push.
    ...activity.items
      .filter((i) => !i.isRead)
      .map((i) => ({
        title: '예약 변경',
        body: i.summary,
        reservationId: i.reservationId,
        logId: i.id,
        action: i.action,
        occurredAt: i.occurredAt,
      })),
  ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return { alerts, count: counts.totalBadgeCount + Math.min(activity.unreadCount, ACTIVITY_SHOWN) };
}

// Same text as the Telegram message (templates.ts formatReservationTelegramText): title "🟢 [중앙점] 신규 예약",
// body its first dash lines. Alerts without a reservation (가입 승인 대기) keep their own title and summary.
async function alertText(db: Db, a: Alert): Promise<{ title: string; body: string }> {
  if (!a.reservationId) return { title: a.title, body: a.body };
  const [row] = await db
    .select({ r: reservations, branchNameI18n: branches.nameI18n })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, a.reservationId))
    .limit(1);
  if (!row) return { title: a.title, body: a.body };
  let title = a.title;
  let moveLine: string | null = null;
  if (a.logId) {
    const [log] = await db.select({ changes: activityLogs.changesJson }).from(activityLogs).where(eq(activityLogs.id, a.logId)).limit(1);
    const changes = log?.changes ?? {};
    title = activityTitle(a.action ?? '', changes, a.reservationId);
    if (a.action === 'RESERVATION_TRANSFER') moveLine = await transferLine(db, changes, a.reservationId);
  }
  // Bell alerts (반송, 발송 실패, 미결제) are all warnings, like Telegram's ⚠️ 예약금 미결제.
  const emoji = a.logId ? telegramTitleEmoji(title) : '⚠️';
  const { r } = row;
  return {
    title: `${emoji} [${shortBranchName(row.branchNameI18n.ko ?? row.branchNameI18n.en)}] ${title}`,
    body: [
      `- 예약번호: ${r.reservationCode}`,
      `- 방문일: ${formatKoVisitDateTime(r.reservedDate, r.slotTime)}`,
      `- 이름: ${r.guestName}`,
      `- 인원: ${r.pax}명`,
      ...(moveLine ? [`- ${moveLine}`] : []),
    ].join('\n'),
  };
}

// The branch channel's extra line: "사유: 강남점으로 이동" on the old reservation, "중앙점에서 이동" on the new one.
async function transferLine(db: Db, changes: Record<string, unknown>, reservationId: string): Promise<string | null> {
  const ids = changes.branchId as { before?: string; after?: string } | undefined;
  if (!ids?.before || !ids.after) return null;
  const rows = await db.select({ id: branches.id, n: branches.nameI18n }).from(branches).where(inArray(branches.id, [ids.before, ids.after]));
  const name = (id: string) => {
    const n = rows.find((b) => b.id === id)?.n;
    return n ? (n.ko ?? n.en) : null;
  };
  const from = name(ids.before);
  const to = name(ids.after);
  if (changes.fromReservationId === reservationId) return to ? `사유: ${to}으로 이동` : null;
  return from ? `${from}에서 이동` : null;
}

// One pass: every device on an active session whose admin has a header alert newer than the last one pushed to it.
// Never throws for one device: a failed send is logged, a gone subscription (404/410) is deleted.
export async function runPushCycle(
  db: Db,
  clock: ClockPort,
  cfg: PushConfig,
  logger: FastifyBaseLogger,
  appEnv: 'local' | 'dev' | 'prod',
): Promise<void> {
  const now = clock.now();
  const subs = await db
    .select({
      sub: pushSubscriptions,
      userId: adminUsers.id,
      role: adminUsers.role,
    })
    .from(pushSubscriptions)
    .innerJoin(adminSessions, eq(adminSessions.id, pushSubscriptions.sessionId))
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
    .where(
      and(
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now),
        gt(adminSessions.absoluteExpiresAt, now),
        eq(adminUsers.approvalStatus, 'APPROVED'),
      ),
    );
  if (!subs.length) return;

  const envTag = appEnv === 'prod' ? '' : `[${appEnv.toUpperCase()}] `;
  for (const userId of new Set(subs.map((s) => s.userId))) {
    const mine = subs.filter((s) => s.userId === userId);
    const role = mine[0]!.role;
    // Only id, role and branches matter to the alert queries.
    const principal = { id: userId, role, branchIds: await loadBranchIds(db, userId, role) } as AdminPrincipal;
    const { alerts, count } = await loadAlerts(db, clock, principal);
    for (const { sub } of mine) {
      const fresh = alerts.filter((a) => new Date(a.occurredAt) > sub.notifiedUntil);
      if (!fresh.length) continue;
      const top = fresh[0]!;
      const text = await alertText(db, top);
      const payload = JSON.stringify({
        title: envTag + text.title,
        body: fresh.length > 1 ? `${text.body}\n외 ${fresh.length - 1}건` : text.body,
        url: top.reservationId ? `/reservations/${top.reservationId}` : '/',
        count,
      });
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, {
          vapidDetails: cfg,
          TTL: 24 * 3600,
          urgency: 'high',
        });
        await db
          .update(pushSubscriptions)
          .set({ notifiedUntil: new Date(top.occurredAt) })
          .where(eq(pushSubscriptions.endpoint, sub.endpoint));
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint));
        } else {
          // The push service's body says why (e.g. Apple `BadJwtToken`, FCM key mismatch); no secrets in it.
          const body = String((err as { body?: unknown }).body ?? '').slice(0, 300);
          logger.warn({ status, host: new URL(sub.endpoint).hostname, body, err: (err as Error).message }, 'web push send failed');
        }
      }
    }
  }
}

// Pushes after app events (debounced, one pass at a time). Returns the stop function for app close.
export function startPushNotifier(
  db: Db,
  clock: ClockPort,
  eventBus: AppEventBus,
  cfg: PushConfig,
  logger: FastifyBaseLogger,
  appEnv: 'local' | 'dev' | 'prod',
): () => void {
  let timer: NodeJS.Timeout | null = null;
  let chain = Promise.resolve();
  const unsubscribe = eventBus.subscribe((event) => {
    if (event.type === 'SLOT_CHANGED' || event.type === 'SESSION_REVOKED' || timer) return;
    timer = setTimeout(() => {
      timer = null;
      chain = chain
        .then(() => runPushCycle(db, clock, cfg, logger, appEnv))
        .catch((err: unknown) => logger.warn({ err: (err as Error).message }, 'web push cycle failed'));
    }, PUSH_DEBOUNCE_MS);
  });
  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
  };
}
