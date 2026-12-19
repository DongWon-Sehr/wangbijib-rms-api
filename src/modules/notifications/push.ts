import { createECDH } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import webpush from 'web-push';
import type { Db } from '../../infra/db/client.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import { adminSessions, adminUsers, pushSubscriptions } from '../../infra/db/schema/index.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { loadBranchIds, type AdminPrincipal } from '../auth/session.js';
import { getNotificationCounts, listActivityFeed, listNotificationItems } from './service.js';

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
const ACTIVITY_TITLES = { CREATED: '신규 예약', UPDATED: '예약 변경', CANCELLED: '예약 취소' } as const;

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
  url: string;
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
      url: i.reservationId ? `/reservations/${i.reservationId}` : '/',
      occurredAt: i.occurredAt,
    })),
    // Own actions and already opened reservations are read: they never push.
    ...activity.items
      .filter((i) => !i.isRead)
      .map((i) => ({
        title: i.branchNameKo ? `${ACTIVITY_TITLES[i.changeType]} · ${i.branchNameKo}` : ACTIVITY_TITLES[i.changeType],
        body: i.summary,
        url: i.reservationId ? `/reservations/${i.reservationId}` : '/',
        occurredAt: i.occurredAt,
      })),
  ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return { alerts, count: counts.totalBadgeCount + Math.min(activity.unreadCount, ACTIVITY_SHOWN) };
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
      const payload = JSON.stringify({
        title: envTag + top.title,
        body: fresh.length > 1 ? `${top.body} 외 ${fresh.length - 1}건` : top.body,
        url: top.url,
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
