import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../infra/db/client.js';
import { ValidationError } from '../../infra/http/errors.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { BotProtectionPort } from '../../ports/bot-protection.port.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import {
  cancelManageBodySchema,
  cancelManageHeadersSchema,
  cancelManageResponseSchema,
  getManageResponseSchema,
  lookupBodySchema,
  lookupResponseSchema,
  manageTokenParamsSchema,
  patchManageBodySchema,
  patchManageResponseSchema,
  resendLinkBodySchema,
  resendLinkResponseSchema,
} from './manage-schemas.js';
import {
  cancelManageReservation,
  getManageReservation,
  lookupManageReservation,
  patchManageReservation,
  resendManageLinks,
} from './manage-service.js';
import type { PaymentTestDeposit } from '../payments/policy.js';
import { normalizeGuestEmail } from './policy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PublicManageRoutesOptions {
  db?: Db;
  manageTokenSecret: string;
  bookingOrigin: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  rateLimiter: RateLimiter;
  payment?: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
  paymentTestDeposit?: PaymentTestDeposit;
}

export const publicManageRoutes: FastifyPluginAsyncZod<PublicManageRoutesOptions> = async (
  app,
  opts,
) => {
  // Security headers for all /public/manage/* responses (security-rbac-and-privacy-policy.md 3.6).
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  const requireDeps = () => {
    if (!opts.db) throw new Error('Database not configured');
    return {
      db: opts.db,
      manageTokenSecret: opts.manageTokenSecret,
      bookingOrigin: opts.bookingOrigin,
      clock: opts.clock,
      botProtection: opts.botProtection,
      ...(opts.payment ? { payment: opts.payment } : {}),
      ...(opts.notifications ? { notifications: opts.notifications } : {}),
      ...(opts.paymentTestDeposit ? { paymentTestDeposit: opts.paymentTestDeposit } : {}),
    };
  };

  app.post(
    '/api/v1/public/manage/resend-link',
    {
      schema: {
        tags: ['public'],
        summary: 'Resend the management link of the upcoming CONFIRMED reservation (404 RESERVATION_LOOKUP_FAILED if none)',
        body: resendLinkBodySchema,
        response: {
          200: resendLinkResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const normalizedEmail = normalizeGuestEmail(req.body.guestEmail);
      opts.rateLimiter.enforce(RATE_LIMITS.resendLinkIp, req.ip, reply);
      opts.rateLimiter.enforce(RATE_LIMITS.resendLinkEmail, normalizedEmail, reply);

      const cooldown = opts.rateLimiter.consume(RATE_LIMITS.resendLinkCooldown, normalizedEmail);
      const { message } = await resendManageLinks(requireDeps(), {
        guestEmail: req.body.guestEmail,
        turnstileToken: req.body.turnstileToken,
        remoteIp: req.ip,
        withinCooldown: !cooldown.allowed,
      });
      return { data: { message } };
    },
  );

  app.post(
    '/api/v1/public/manage/lookup',
    {
      schema: {
        tags: ['public'],
        summary: 'Look up a reservation with code + email or phone (2-factor) to obtain manage token',
        body: lookupBodySchema,
        response: {
          200: lookupResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const normalizedCode = req.body.reservationCode.trim().toUpperCase();
      opts.rateLimiter.enforce(RATE_LIMITS.lookupIp, req.ip, reply);
      opts.rateLimiter.enforce(RATE_LIMITS.lookupCode, normalizedCode, reply);

      const data = await lookupManageReservation(requireDeps(), req.body, req.ip);
      return { data };
    },
  );

  app.get(
    '/api/v1/public/manage/:token',
    {
      schema: {
        tags: ['public'],
        summary: 'Get reservation details using stateless HMAC manage token',
        params: manageTokenParamsSchema,
        response: {
          200: getManageResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.manageTokenIp, req.ip, reply);
      const data = await getManageReservation(requireDeps(), req.params.token);
      return { data };
    },
  );

  app.patch(
    '/api/v1/public/manage/:token',
    {
      schema: {
        tags: ['public'],
        summary: 'Modify a confirmed reservation using manage token',
        params: manageTokenParamsSchema,
        body: patchManageBodySchema,
        response: {
          200: patchManageResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.manageTokenIp, req.ip, reply);
      const data = await patchManageReservation(requireDeps(), req.params.token, req.body);
      return { data };
    },
  );

  app.post(
    '/api/v1/public/manage/:token/cancel',
    {
      schema: {
        tags: ['public'],
        summary: 'Cancel a confirmed reservation using manage token',
        params: manageTokenParamsSchema,
        headers: cancelManageHeadersSchema,
        body: cancelManageBodySchema,
        response: {
          200: cancelManageResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.manageTokenIp, req.ip, reply);

      const rawIdem = req.headers['idempotency-key'];
      const idempotencyKey = (Array.isArray(rawIdem) ? rawIdem[0] : rawIdem)?.trim();
      if (!idempotencyKey || !UUID_RE.test(idempotencyKey)) {
        throw new ValidationError('Valid UUID Idempotency-Key header is required.', {
          field: 'idempotency-key',
        });
      }

      return cancelManageReservation(
        requireDeps(),
        req.params.token,
        idempotencyKey,
        req.body?.reason,
      );
    },
  );
};
