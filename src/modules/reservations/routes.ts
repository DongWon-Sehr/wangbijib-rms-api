import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../infra/db/client.js';
import { assertBookingSession } from '../../infra/http/booking-session.js';
import { ValidationError } from '../../infra/http/errors.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { BotProtectionPort } from '../../ports/bot-protection.port.js';
import type { ClockPort } from '../../ports/clock.port.js';
import type { PaymentProviderPort } from '../../ports/payment.port.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';
import {
  createPublicReservationBodySchema,
  createPublicReservationHeadersSchema,
  createPublicReservationResponseSchema,
  releasePendingBodySchema,
  releasePendingParamsSchema,
} from './schemas.js';
import type { PaymentTestDeposit } from '../payments/policy.js';
import { createPublicReservation, releasePendingReservation } from './service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PublicReservationRoutesOptions {
  db?: Db;
  appSecret: string;
  manageTokenSecret: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  rateLimiter: RateLimiter;
  payment?: PaymentProviderPort;
  notifications?: NotificationRuntimeConfig;
  paymentTestDeposit?: PaymentTestDeposit;
}

export const publicReservationRoutes: FastifyPluginAsyncZod<PublicReservationRoutesOptions> = async (
  app,
  opts,
) => {
  app.post(
    '/api/v1/public/reservations',
    {
      schema: {
        tags: ['public'],
        summary: 'Create a public reservation (1-8 guests confirmed immediately)',
        headers: createPublicReservationHeadersSchema,
        body: createPublicReservationBodySchema,
        response: {
          201: createPublicReservationResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.createReservationIp, req.ip, reply);
      const now = opts.clock.now();
      const rawSession = req.headers['x-booking-session'];
      const sessionToken = Array.isArray(rawSession) ? rawSession[0] : rawSession;
      assertBookingSession(opts.appSecret, sessionToken, now);

      const rawIdem = req.headers['idempotency-key'];
      const idempotencyKey = (Array.isArray(rawIdem) ? rawIdem[0] : rawIdem)?.trim();
      if (!idempotencyKey || !UUID_RE.test(idempotencyKey)) {
        throw new ValidationError('Valid UUID Idempotency-Key header is required.', {
          field: 'idempotency-key',
        });
      }

      if (!opts.db) throw new Error('Database not configured');
      const result = await createPublicReservation(
        {
          db: opts.db,
          appSecret: opts.appSecret,
          manageTokenSecret: opts.manageTokenSecret,
          clock: opts.clock,
          botProtection: opts.botProtection,
          ...(opts.payment ? { payment: opts.payment } : {}),
          ...(opts.notifications ? { notifications: opts.notifications } : {}),
          ...(opts.paymentTestDeposit ? { paymentTestDeposit: opts.paymentTestDeposit } : {}),
        },
        {
          idempotencyKey,
          body: req.body,
          remoteIp: req.ip,
        },
      );

      return reply.status(201).send(result.body);
    },
  );

  // reservation-api.md 4.3.2: authorized by the pendingToken alone (no booking session; the guest may be leaving).
  app.post(
    '/api/v1/public/reservations/:code/release',
    {
      schema: {
        tags: ['public'],
        summary: 'Release a PENDING_PAYMENT hold early (idempotent)',
        params: releasePendingParamsSchema,
        body: releasePendingBodySchema,
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.releasePendingIp, req.ip, reply);
      if (!opts.db) throw new Error('Database not configured');
      await releasePendingReservation(
        {
          db: opts.db,
          appSecret: opts.appSecret,
          clock: opts.clock,
          ...(opts.notifications ? { notifications: opts.notifications } : {}),
        },
        { reservationCode: req.params.code, pendingToken: req.body.pendingToken },
      );
      return reply.status(204).send(null);
    },
  );
};
