import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../infra/db/client.js';
import { assertBookingSession, issueBookingSessionToken } from '../../infra/http/booking-session.js';
import { NotFoundError, ValidationError } from '../../infra/http/errors.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import type { BotProtectionPort } from '../../ports/bot-protection.port.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';
import { findVisibleBranchBySlug } from '../branches/repo.js';
import { assertAvailabilityPreconditions, evaluateAvailability } from './policy.js';
import { loadBranchAvailabilityData } from './repo.js';
import {
  availabilityHeadersSchema,
  availabilityParamsSchema,
  availabilityQuerySchema,
  availabilityResponseSchema,
  bookingSessionBodySchema,
  bookingSessionResponseSchema,
} from './schemas.js';

export interface PublicSlotRoutesOptions {
  db?: Db;
  appSecret: string;
  clock: ClockPort;
  botProtection: BotProtectionPort;
  rateLimiter: RateLimiter;
}

export const publicSlotRoutes: FastifyPluginAsyncZod<PublicSlotRoutesOptions> = async (app, opts) => {
  app.post(
    '/api/v1/public/booking-session',
    {
      schema: {
        tags: ['public'],
        summary: 'Verify Cloudflare Turnstile token and issue a 30-minute booking session token',
        body: bookingSessionBodySchema,
        response: {
          200: bookingSessionResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.bookingSessionIp, req.ip, reply);
      const verified = await opts.botProtection.verify(req.body.turnstileToken, req.ip);
      if (!verified.ok) {
        // Cloudflare error codes only (e.g. invalid-input-secret, timeout-or-duplicate): no token or secret.
        req.log.warn({ errorCodes: verified.errorCodes }, 'turnstile verification failed');
        throw new ValidationError(
          'Bot verification failed.',
          verified.errorCodes ? { errorCodes: verified.errorCodes } : undefined,
          'TURNSTILE_FAILED',
        );
      }
      return { data: issueBookingSessionToken(opts.appSecret, opts.clock.now()) };
    },
  );

  app.get(
    '/api/v1/public/branches/:slug/availability',
    {
      schema: {
        tags: ['public'],
        summary: 'Get available 10-minute slots for a branch, date, and party size',
        params: availabilityParamsSchema,
        querystring: availabilityQuerySchema,
        headers: availabilityHeadersSchema,
        response: {
          200: availabilityResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.availabilityIp, req.ip, reply);
      const now = opts.clock.now();
      const rawHeader = req.headers['x-booking-session'];
      const token = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      assertBookingSession(opts.appSecret, token, now);
      opts.rateLimiter.enforce(RATE_LIMITS.availabilitySession, token!, reply);

      if (!opts.db) throw new Error('Database not configured');
      const found = await findVisibleBranchBySlug(opts.db, req.params.slug);
      if (!found) {
        throw new NotFoundError('Branch not found.');
      }
      const branch = { ...found, ...(await getBookingPolicy(opts.db)) };

      assertAvailabilityPreconditions({
        now,
        branchSlug: branch.slug,
        date: req.query.date,
        pax: req.query.pax,
        branch,
      });

      const data = await loadBranchAvailabilityData(opts.db, branch.id, req.query.date, now);
      return {
        data: evaluateAvailability({
          now,
          branchSlug: branch.slug,
          date: req.query.date,
          pax: req.query.pax,
          branch,
          ...data,
        }),
      };
    },
  );
};
