import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyServerOptions } from 'fastify';
import swagger from '@fastify/swagger';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { createAdapters, type AppAdapters } from './adapters/index.js';
import type { Env } from './config/env.js';
import { registerRequestContext } from './infra/context/request-context.js';
import type { Db } from './infra/db/client.js';
import { AppEventBus } from './infra/events/event-bus.js';
import { registerCors } from './infra/http/cors.js';
import { registerErrorHandlers } from './infra/http/errors.js';
import { parseCookies } from './infra/http/cookies.js';
import { RATE_LIMITS, RateLimiter } from './infra/http/rate-limit.js';
import { hashSessionToken } from './modules/auth/session.js';
import { loggerOptions } from './infra/logger/pino.js';
import { adminOpsRoutes } from './modules/admin-ops/routes.js';
import { adminReservationRoutes } from './modules/admin-reservations/routes.js';
import { adminAuthRoutes } from './modules/auth/routes.js';
import { publicBranchRoutes } from './modules/branches/routes.js';
import { processOutboxBatch, sendDevAlertTelegram } from './modules/notifications/outbox.js';
import { notificationRoutes } from './modules/notifications/routes.js';
import { BatchScheduler } from './modules/notifications/scheduler.js';
import {
  anonymizeOldPiiJob,
  cleanupExpiredSessionsJob,
  purgeAbandonedHoldsJob,
  purgeRejectedUsersJob,
  syncPublicHolidaysJob,
} from './modules/system/jobs.js';
import type { NotificationRuntimeConfig } from './modules/notifications/service.js';
import { autoVoidVisitedDepositsJob, expirePendingPaymentsJob, fillMissingStripeFeesJob, holdSavedCardsJob } from './modules/payments/jobs.js';
import { sendLegacyDepositRemindersJob, sendVisitRemindersJob } from './modules/notifications/visit-reminder.js';
import { createPaymentOutboxHandler } from './modules/payments/outbox-handler.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { publicManageRoutes } from './modules/reservations/manage-routes.js';
import { publicReservationRoutes } from './modules/reservations/routes.js';
import { publicSlotRoutes } from './modules/slots/routes.js';
import { registerLifecycleAlerts } from './modules/system/lifecycle-alert.js';
import { systemRoutes, version } from './modules/system/routes.js';
import { setMailAssetOrigin } from './modules/notifications/templates.js';
import { safeErrorText } from './infra/logger/safe-error.js';

export interface AppDeps {
  env: Env;
  db?: Db;
  checkDb: () => Promise<boolean>;
  adapters?: Partial<AppAdapters>;
  eventBus?: AppEventBus;
  enableScheduler?: boolean;
  logger?: FastifyServerOptions['logger'];
}

// App factory + composition root (backend-architecture.md 3.1). Tests build it with fakes.
export async function buildApp(deps: AppDeps) {
  const { env } = deps;
  setMailAssetOrigin(env.API_BASE_URL);
  const base = Fastify({
    logger: deps.logger ?? loggerOptions(env) ?? false,
    trustProxy: env.TRUST_PROXY,
    routerOptions: { maxParamLength: 200 },
    genReqId: () => `req_${randomUUID()}`,
  });
  base.setValidatorCompiler(validatorCompiler);
  base.setSerializerCompiler(serializerCompiler);
  registerRequestContext(base);
  registerCors(base, [env.BOOKING_ORIGIN, env.CONSOLE_ORIGIN]);
  registerErrorHandlers(base);
  const app = base.withTypeProvider<ZodTypeProvider>();

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Wangbijib RMS API', version: '1.0.0' },
    },
    transform: jsonSchemaTransform,
  });
  // /openapi.json is exposed only outside prod (backend-architecture.md 7.1).
  if (env.APP_ENV !== 'prod') {
    app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  }

  const adapters: AppAdapters = { ...createAdapters(env), ...deps.adapters };
  const rateLimiter = new RateLimiter(adapters.clock);
  // reservation-api.md 11.2: /api/v1/admin/* 300 req/min per session (per IP before login).
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS' || !req.url.startsWith('/api/v1/admin/')) return;
    const token = parseCookies(req.headers.cookie)[env.SESSION_COOKIE_NAME];
    rateLimiter.enforce(RATE_LIMITS.adminSession, token ? hashSessionToken(token) : `ip:${req.ip}`, reply);
  });
  const eventBus = deps.eventBus ?? new AppEventBus();

  const paymentTestDeposit = env.PAYMENT_TEST_EMAILS.length
    ? { emails: new Set(env.PAYMENT_TEST_EMAILS), usd: env.PAYMENT_TEST_DEPOSIT_USD }
    : undefined;
  // Count only: the emails are PII (payment-and-deposit-policy.md 2.1.1).
  const testDepositNote = paymentTestDeposit
    ? `payment test deposit override active for ${paymentTestDeposit.emails.size} email(s) ($${paymentTestDeposit.usd})`
    : null;
  if (testDepositNote && env.APP_ENV === 'prod') {
    // Allowed in prod for the pre-opening live $2 test only, so it is loud: clear PAYMENT_TEST_EMAILS after the test.
    app.log.error(`PROD WARNING: ${testDepositNote}. Clear PAYMENT_TEST_EMAILS after the live payment test.`);
  } else if (testDepositNote) {
    app.log.warn(testDepositNote);
  }

  const notificationConfig: NotificationRuntimeConfig | undefined = deps.db
    ? {
        manageTokenSecret: env.MANAGE_TOKEN_SECRET,
        bookingOrigin: env.BOOKING_ORIGIN,
        consoleOrigin: env.CONSOLE_ORIGIN,
        outbox: {
          db: deps.db,
          email: adapters.email,
          telegram: adapters.telegram,
          eventBus,
          clock: adapters.clock,
          logger: app.log,
          consoleOrigin: env.CONSOLE_ORIGIN,
          devChatId: env.TELEGRAM_CHAT_ID_TEST,
          appEnv: env.APP_ENV,
          paymentJobHandler: createPaymentOutboxHandler(
            deps.db,
            adapters.payment,
            eventBus,
            adapters.clock,
            {
              db: deps.db,
              telegram: adapters.telegram,
              clock: adapters.clock,
              consoleOrigin: env.CONSOLE_ORIGIN,
              devChatId: env.TELEGRAM_CHAT_ID_TEST,
              appEnv: env.APP_ENV,
            },
            () => notificationConfig,
          ),
        },
      }
    : undefined;

  if (testDepositNote && env.APP_ENV === 'prod' && notificationConfig) {
    void sendDevAlertTelegram(
      notificationConfig.outbox,
      'PAYMENT_TEST_EMAILS_IN_PROD',
      `[서버] 설정 경고 - 결제 테스트 이메일\n운영 서버에 결제 테스트 이메일(PAYMENT_TEST_EMAILS ${paymentTestDeposit!.emails.size}개)이 설정되어 있습니다.\n해당 이메일 예약은 예약금이 $${paymentTestDeposit!.usd}로 바뀝니다. 실결제 테스트가 끝나면 비우고 재시작하세요.`,
    );
  }

  if (deps.db && notificationConfig && (deps.enableScheduler ?? env.NODE_ENV !== 'test')) {
    const db = deps.db;
    const lastAlertAt = new Map<string, number>();
    // [배치] alert on batch failure, throttled to one per job per hour (minute jobs could otherwise spam).
    const scheduler = new BatchScheduler(db, app.log, async (jobName, err) => {
      const nowMs = adapters.clock.now().getTime();
      if (nowMs - (lastAlertAt.get(jobName) ?? 0) < 3_600_000) return;
      lastAlertAt.set(jobName, nowMs);
      const reason = safeErrorText(err);
      await sendDevAlertTelegram(
        notificationConfig.outbox,
        'BATCH_JOB_FAILED',
        `[배치] 자동 작업 - 실패\n작업: ${jobName}\n사유: ${reason.slice(0, 300)}`,
      );
    });
    scheduler.register(
      {
        name: 'process-outbox',
        intervalMs: 60_000,
        run: async () => {
          await processOutboxBatch(notificationConfig.outbox);
        },
      },
      true,
    );
    scheduler.register(
      {
        name: 'expire-pending-payments',
        intervalMs: 60_000,
        run: async () => {
          await expirePendingPaymentsJob(deps.db!, adapters.clock, eventBus);
        },
      },
      true,
    );
    scheduler.register(
      {
        name: 'auto-void-visited-deposits',
        intervalMs: 3_600_000,
        run: async () => {
          await autoVoidVisitedDepositsJob(deps.db!, adapters.clock, notificationConfig.outbox);
        },
      },
      true,
    );
    const holdSavedCards = {
      name: 'hold-saved-cards',
      intervalMs: 300_000,
      run: async () => {
        await holdSavedCardsJob(deps.db!, adapters.clock, adapters.payment, notificationConfig);
      },
    };
    scheduler.register(holdSavedCards, true);
    // A date moved inside the hold window is held at once. Same lock as the batch, so the two never hold one card twice;
    // if the batch is mid-run this is skipped and its next tick picks the card up.
    notificationConfig.holdSavedCardsNow = () => scheduler.runNow(holdSavedCards);
    // Daily jobs (backend-architecture.md 6.2) run hourly + on start: their queries only pick due rows.
    const hourly = (name: string, run: () => Promise<unknown>) =>
      scheduler.register({ name, intervalMs: 3_600_000, run: async () => void (await run()) }, true);
    hourly('cleanup-expired-sessions', () => cleanupExpiredSessionsJob(db, adapters.clock));
    hourly('purge-rejected-users', () => purgeRejectedUsersJob(db, adapters.clock, adapters.telegram, env.CONSOLE_ORIGIN));
    hourly('anonymize-old-pii', () => anonymizeOldPiiJob(db, adapters.clock));
    hourly('fill-missing-stripe-fees', () => fillMissingStripeFeesJob(db, adapters.clock, adapters.payment));
    hourly('purge-abandoned-holds', () => purgeAbandonedHoldsJob(db, adapters.clock, app.log));
    hourly('send-visit-reminders', () => sendVisitRemindersJob(db, notificationConfig));
    hourly('send-legacy-deposit-reminders', () => sendLegacyDepositRemindersJob(db, notificationConfig));
    hourly('sync-public-holidays', () =>
      syncPublicHolidaysJob(db, env.DATA_GO_KR_SERVICE_KEY, adapters.clock, eventBus),
    );
    app.addHook('onClose', async () => {
      await scheduler.stop();
    });
    registerLifecycleAlerts(app, notificationConfig.outbox, env.APP_ENV, version);
  }

  await app.register(systemRoutes, { checkDb: deps.checkDb });
  await app.register(publicBranchRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    rateLimiter,
  });
  await app.register(publicSlotRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    appSecret: env.APP_SECRET,
    manageTokenSecret: env.MANAGE_TOKEN_SECRET,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
  });
  await app.register(publicReservationRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    appSecret: env.APP_SECRET,
    manageTokenSecret: env.MANAGE_TOKEN_SECRET,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
    payment: adapters.payment,
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
    ...(paymentTestDeposit ? { paymentTestDeposit } : {}),
  });
  await app.register(publicManageRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    manageTokenSecret: env.MANAGE_TOKEN_SECRET,
    bookingOrigin: env.BOOKING_ORIGIN,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
    payment: adapters.payment,
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
    ...(paymentTestDeposit ? { paymentTestDeposit } : {}),
  });

  await app.register(adminAuthRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    oauth: adapters.oauth,
    rateLimiter,
    appSecret: env.APP_SECRET,
    appEnv: env.APP_ENV,
    consoleOrigin: env.CONSOLE_ORIGIN,
    cookieDomain: env.COOKIE_DOMAIN,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    ...(env.BOOTSTRAP_ADMIN_EMAIL ? { bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL } : {}),
    telegram: adapters.telegram,
    eventBus,
    devLoginEnabled: env.DEV_LOGIN_ENABLED,
  });
  await app.register(adminReservationRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    consoleOrigin: env.CONSOLE_ORIGIN,
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
  });
  await app.register(notificationRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    eventBus,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    consoleOrigin: env.CONSOLE_ORIGIN,
    ...(env.EMAIL_WEBHOOK_SECRET ? { emailWebhookSecret: env.EMAIL_WEBHOOK_SECRET } : {}),
    appEnv: env.APP_ENV,
    ...(notificationConfig ? { runtimeConfig: notificationConfig } : {}),
    ...(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
      ? { push: { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT } }
      : {}),
  });
  await app.register(paymentRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    payment: adapters.payment,
    manageTokenSecret: env.MANAGE_TOKEN_SECRET,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    consoleOrigin: env.CONSOLE_ORIGIN,
    ...(env.PAYPAL_WEBHOOK_ID ? { paypalWebhookId: env.PAYPAL_WEBHOOK_ID } : {}),
    ...(env.STRIPE_WEBHOOK_SECRET ? { stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET } : {}),
    ...(adapters.paymentChecks ? { paymentChecks: adapters.paymentChecks } : {}),
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
    rateLimiter,
  });
  await app.register(adminOpsRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    eventBus,
    rateLimiter,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    consoleOrigin: env.CONSOLE_ORIGIN,
    bookingOrigin: env.BOOKING_ORIGIN,
    ...(env.DATA_GO_KR_SERVICE_KEY ? { dataGoKrServiceKey: env.DATA_GO_KR_SERVICE_KEY } : {}),
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
