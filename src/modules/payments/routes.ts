import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import { CHECKOUT_PROVIDERS } from '../../infra/db/schema/index.js';
import { ValidationError } from '../../infra/http/errors.js';
import { runIdempotent } from '../../infra/http/idempotency.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import { authenticateAdminRequest } from '../auth/guard.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import { listEnabledProviders, listProviderSettings, setProviderEnabled, type PaymentChecks } from './providers.js';
import {
  adminMarkLegacyPaid,
  adminMarkLegacyRefunded,
  adminCaptureNoShowDeposit,
  adminRefundDeposit,
  adminVoidDeposit,
  authorizeAdditionalPublicReservation,
  authorizePublicReservation,
  handlePayPalWebhook,
  handleStripeWebhook,
  type PaymentServiceDeps,
} from './service.js';

export interface PaymentRoutesOptions {
  db?: Db;
  clock: ClockPort;
  payment: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
  manageTokenSecret: string;
  sessionCookieName: string;
  consoleOrigin: string;
  paypalWebhookId?: string;
  stripeWebhookSecret?: string;
  paymentChecks?: PaymentChecks;
  rateLimiter?: RateLimiter;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.uuid();

function requireIdempotencyKey(header: string | string[] | undefined): string {
  const key = Array.isArray(header) ? header[0] : header;
  if (!key || !UUID_RE.test(key.trim())) {
    throw new ValidationError('Idempotency-Key header (UUID) is required.', {
      header: 'Idempotency-Key',
    });
  }
  return key.trim();
}

export const paymentRoutes: FastifyPluginAsyncZod<PaymentRoutesOptions> = async (app, opts) => {
  const svcDeps = (): PaymentServiceDeps => {
    if (!opts.db || !opts.notifications) throw new Error('Payment service not configured');
    return {
      db: opts.db,
      clock: opts.clock,
      payment: opts.payment,
      notifications: opts.notifications,
      manageTokenSecret: opts.manageTokenSecret,
      ...(opts.paypalWebhookId ? { paypalWebhookId: opts.paypalWebhookId } : {}),
      ...(opts.stripeWebhookSecret ? { stripeWebhookSecret: opts.stripeWebhookSecret } : {}),
    };
  };

  const authCfg = () => {
    if (!opts.db) throw new Error('Database not configured');
    return {
      db: opts.db,
      clock: opts.clock,
      sessionCookieName: opts.sessionCookieName,
      consoleOrigin: opts.consoleOrigin,
    };
  };

  // Deposit void/capture/refund require Idempotency-Key (reservation-api.md 6.9).
  async function idempotentAdmin<T>(
    req: { headers: Record<string, string | string[] | undefined>; params: { id: string }; body?: unknown },
    principalId: string,
    action: 'void' | 'capture' | 'refund' | 'legacy-refunded' | 'legacy-paid',
    run: () => Promise<T>,
  ): Promise<{ data: T }> {
    const idemKey = requireIdempotencyKey(req.headers['idempotency-key']);
    const result = await runIdempotent({
      db: svcDeps().db,
      key: idemKey,
      scope: `admin:deposit:${action}:${req.params.id}:${principalId}`,
      payload: req.body ?? {},
      now: opts.clock.now(),
      run: async () => ({ status: 200, body: { data: await run() } }),
    });
    return result.body as { data: T };
  }

  // 4.4 POST /api/v1/public/reservations/:code/payment/authorize (PayPal and Stripe). The /paypal/ path is the
  // pre-1.4.0 alias the booking site still calls; release 2 removes it (data-model.md 10).
  for (const [path, deprecated] of [
    ['/api/v1/public/reservations/:code/payment/authorize', false],
    ['/api/v1/public/reservations/:code/paypal/authorize', true],
  ] as const) app.post(
    path,
    {
      schema: {
        tags: ['Public Payments'],
        summary: deprecated
          ? 'Deprecated alias of POST /public/reservations/:code/payment/authorize (removed in release 2)'
          : 'Authorize the deposit (PayPal order or Stripe intent) and confirm a 9+ guest reservation',
        deprecated,
        params: z.object({ code: z.string().min(4).max(32) }),
        body: z.object({ orderId: z.string().min(3).max(128) }),
        response: {
          200: z.object({
            data: z.object({
              reservationCode: z.string(),
              status: z.literal('CONFIRMED'),
              // CARD_SAVED: Stripe saved the card and holds nothing until `depositHoldAt`.
              depositStatus: z.enum(['AUTHORIZED', 'CARD_SAVED']),
              totalAuthorizedAmountUsd: z.number(),
              depositExpiresAt: z.string().nullable(),
              depositHoldAt: z.string().nullable(),
              // Guest manage token, same as the confirmation mail's /r/:token link.
              manageToken: z.string(),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter?.enforce(RATE_LIMITS.paymentAuthorizeIp, req.ip, reply);
      const deps = svcDeps();
      const idemKey = requireIdempotencyKey(req.headers['idempotency-key']);
      const result = await runIdempotent({
        db: deps.db,
        key: idemKey,
        // Same scope on both paths (and as before 1.4.0), so a retry on the other path replays instead of running twice.
        scope: `public:paypal:authorize:${req.params.code}`,
        payload: req.body,
        now: opts.clock.now(),
        run: async () => {
          const data = await authorizePublicReservation(deps, {
            reservationCode: req.params.code,
            orderId: req.body.orderId,
          });
          return { status: 200, body: { data } };
        },
      });
      return result.body;
    },
  );

  // 4.7 POST /api/v1/public/manage/:token/payment/authorize-additional; /paypal/ is the deprecated alias (see 4.4).
  for (const [path, deprecated] of [
    ['/api/v1/public/manage/:token/payment/authorize-additional', false],
    ['/api/v1/public/manage/:token/paypal/authorize-additional', true],
  ] as const) app.post(
    path,
    {
      schema: {
        tags: ['Public Payments'],
        summary: deprecated
          ? 'Deprecated alias of POST /public/manage/:token/payment/authorize-additional (removed in release 2)'
          : 'Authorize replacement deposit order for pax increase or date extension',
        deprecated,
        params: z.object({ token: z.string().min(10).max(200) }),
        body: z.object({ orderId: z.string().min(3).max(128) }),
        response: {
          200: z.object({
            data: z.object({
              reservationCode: z.string(),
              status: z.string(),
              reservedDate: z.string(),
              slotTime: z.string(),
              pax: z.number().int(),
              depositStatus: z.string(),
              totalAuthorizedAmountUsd: z.number(),
              depositExpiresAt: z.string().nullable(),
              depositHoldAt: z.string().nullable(),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter?.enforce(RATE_LIMITS.manageTokenIp, req.ip, reply);
      const deps = svcDeps();
      const idemKey = requireIdempotencyKey(req.headers['idempotency-key']);
      const result = await runIdempotent({
        db: deps.db,
        key: idemKey,
        scope: `public:paypal:authorize-additional:${req.params.token.slice(0, 24)}`,
        payload: req.body,
        now: opts.clock.now(),
        run: async () => {
          const data = await authorizeAdditionalPublicReservation(deps, {
            token: req.params.token,
            orderId: req.body.orderId,
          });
          return { status: 200, body: { data } };
        },
      });
      return result.body;
    },
  );

  // 6.7 POST /api/v1/admin/reservations/:id/deposit/void
  app.post(
    '/api/v1/admin/reservations/:id/deposit/void',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Void the active deposit hold, PayPal or Stripe (MANAGER+; CONFIRMED, CANCELLED or NO_SHOW)',
        params: z.object({ id: uuidSchema }),
        body: z.object({ reason: z.string().max(500).optional() }).optional(),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              paymentId: uuidSchema,
              depositProcessing: z.enum(['COMPLETED', 'RETRYING']),
            }),
          }),
        },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const deps = svcDeps();
      return idempotentAdmin(req, principal.id, 'void', () =>
        adminVoidDeposit(deps.db, principal, req.params.id, req.body?.reason, deps.notifications.outbox),
      );
    },
  );

  // 6.8 POST /api/v1/admin/reservations/:id/deposit/capture
  app.post(
    '/api/v1/admin/reservations/:id/deposit/capture',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Capture 100% of a NO_SHOW reservation deposit still held after its capture job failed (MANAGER+)',
        params: z.object({ id: uuidSchema }),
        body: z.object({ reason: z.string().max(500).optional() }).optional(),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              paymentId: uuidSchema,
              captureAmountUsd: z.number(),
              depositProcessing: z.enum(['COMPLETED', 'RETRYING']),
            }),
          }),
        },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const deps = svcDeps();
      return idempotentAdmin(req, principal.id, 'capture', () =>
        adminCaptureNoShowDeposit(deps.db, principal, req.params.id, req.body?.reason, deps.notifications.outbox),
      );
    },
  );

  // 6.9 POST /api/v1/admin/reservations/:id/deposit/refund
  app.post(
    '/api/v1/admin/reservations/:id/deposit/refund',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Refund 50% or 100% of a captured deposit (MANAGER+)',
        params: z.object({ id: uuidSchema }),
        body: z.object({
          refundRate: z.union([z.literal(50), z.literal(100)]),
          reason: z.string().trim().min(3).max(500),
        }),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              paymentId: uuidSchema,
              refundAmountUsd: z.number(),
              depositProcessing: z.enum(['COMPLETED', 'RETRYING']),
            }),
          }),
        },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'MANAGER');
      const deps = svcDeps();
      return idempotentAdmin(req, principal.id, 'refund', () =>
        adminRefundDeposit(deps.db, principal, req.params.id, req.body, deps.notifications.outbox),
      );
    },
  );

  // POST /api/v1/admin/reservations/:id/deposit/legacy-refunded (ADMIN): record a Squarespace refund done by hand.
  app.post(
    '/api/v1/admin/reservations/:id/deposit/legacy-refunded',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Mark a captured legacy Squarespace deposit as refunded outside the system (ADMIN)',
        params: z.object({ id: uuidSchema }),
        body: z.object({ reason: z.string().max(500).optional() }).optional(),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              paymentId: uuidSchema,
              refundAmountUsd: z.number(),
              depositProcessing: z.enum(['COMPLETED', 'RETRYING']),
            }),
          }),
        },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const deps = svcDeps();
      return idempotentAdmin(req, principal.id, 'legacy-refunded', () =>
        adminMarkLegacyRefunded(deps.db, principal, req.params.id, req.body?.reason, opts.clock.now()),
      );
    },
  );

  // POST /api/v1/admin/reservations/:id/deposit/legacy-paid (ADMIN): an imported DEPOSIT_PENDING guest paid on the old Squarespace link.
  app.post(
    '/api/v1/admin/reservations/:id/deposit/legacy-paid',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Mark an imported legacy DEPOSIT_PENDING deposit as paid on the old Squarespace link (ADMIN)',
        params: z.object({ id: uuidSchema }),
        body: z.object({ amountUsd: z.number().positive().max(10000) }),
        response: {
          200: z.object({
            data: z.object({
              reservationId: uuidSchema,
              paymentId: uuidSchema,
              capturedAmountUsd: z.number(),
              depositStatus: z.literal('CAPTURED'),
            }),
          }),
        },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      const deps = svcDeps();
      return idempotentAdmin(req, principal.id, 'legacy-paid', () =>
        adminMarkLegacyPaid(deps.db, principal, req.params.id, req.body.amountUsd, opts.clock.now()),
      );
    },
  );

  // 9.1 POST /api/v1/webhooks/paypal
  app.post(
    '/api/v1/webhooks/paypal',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'PayPal webhook receiver with signature verification and idempotency',
        body: z.record(z.string(), z.unknown()),
        response: {
          200: z.object({ ok: z.literal(true), duplicate: z.boolean(), processed: z.boolean() }),
        },
      },
    },
    async (req) => {
      const deps = svcDeps();
      const res = await handlePayPalWebhook(deps, req.headers, req.body);
      return { ok: true as const, ...res };
    },
  );

  // POST /api/v1/webhooks/stripe — own scope: Stripe signs the raw bytes, so JSON is kept as text here only.
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    scope.post(
      '/api/v1/webhooks/stripe',
      { schema: { tags: ['Webhooks'], summary: 'Stripe webhook receiver with signature verification and idempotency' } },
      async (req) => {
        const signature = req.headers['stripe-signature'];
        const res = await handleStripeWebhook(svcDeps(), typeof signature === 'string' ? signature : undefined, String(req.body ?? ''));
        return { ok: true as const, ...res };
      },
    );
  });

  // Console: which providers are on. Keys stay in the server env; switching one on needs a passing connection check.
  const providerSchema = z.object({
    code: z.enum(CHECKOUT_PROVIDERS),
    configured: z.boolean(),
    enabled: z.boolean(),
    checkedAt: z.iso.datetime().nullable(),
  });
  app.get(
    '/api/v1/admin/payment-providers',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Deposit payment providers: keys configured, enabled, last connection check (ADMIN)',
        response: { 200: z.object({ data: z.array(providerSchema) }) },
      },
    },
    async (req) => {
      await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await listProviderSettings(svcDeps().db, opts.paymentChecks) };
    },
  );
  app.patch(
    '/api/v1/admin/payment-providers/:code',
    {
      schema: {
        tags: ['Admin Payments'],
        summary: 'Switch a payment provider on (after a live connection check) or off (ADMIN)',
        params: z.object({ code: z.enum(CHECKOUT_PROVIDERS) }),
        body: z.object({ enabled: z.boolean() }),
        response: { 200: z.object({ data: providerSchema }) },
      },
    },
    async (req) => {
      const principal = await authenticateAdminRequest(req, authCfg(), 'ADMIN');
      return { data: await setProviderEnabled(svcDeps().db, principal, req.params.code, req.body.enabled, opts.clock, opts.paymentChecks) };
    },
  );

  // Providers a guest can pay a new deposit with (booking Step 3 shows a choice when there are two).
  app.get(
    '/api/v1/public/payment-providers',
    {
      schema: {
        tags: ['Public Reservations'],
        summary: 'Enabled deposit payment providers',
        response: { 200: z.object({ data: z.object({ providers: z.array(z.enum(CHECKOUT_PROVIDERS)) }) }) },
      },
    },
    async () => ({ data: { providers: await listEnabledProviders(svcDeps().db) } }),
  );
};
