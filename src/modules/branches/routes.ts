import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../infra/db/client.js';
import { RATE_LIMITS, type RateLimiter } from '../../infra/http/rate-limit.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';
import { listPublicBranches } from './repo.js';
import { listPublicBranchesResponseSchema } from './schemas.js';

export interface PublicBranchRoutesOptions {
  db?: Db;
  rateLimiter: RateLimiter;
}

const toHHMM = (t: string) => t.slice(0, 5);

export const publicBranchRoutes: FastifyPluginAsyncZod<PublicBranchRoutesOptions> = async (app, opts) => {
  app.get(
    '/api/v1/public/branches',
    {
      schema: {
        tags: ['public'],
        summary: 'List visible branches (ONLINE and WALK_IN_ONLY) with operating hours and booking policy',
        response: {
          200: listPublicBranchesResponseSchema,
        },
      },
    },
    async (req, reply) => {
      opts.rateLimiter.enforce(RATE_LIMITS.publicBranchesIp, req.ip, reply);
      if (!opts.db) throw new Error('Database not configured');
      const rows = await listPublicBranches(opts.db);
      // Shared by every branch; still sent per branch for booking-site compatibility.
      const policy = await getBookingPolicy(opts.db);
      return {
        data: rows.map((b) => ({
          id: b.id,
          slug: b.slug,
          displayOrder: b.displayOrder,
          bookingMode: b.bookingMode as 'ONLINE' | 'WALK_IN_ONLY',
          isNew: b.isNew,
          nameI18n: b.nameI18n,
          descriptionI18n: b.descriptionI18n,
          address: b.address,
          googleMapLink: b.googleMapLink,
          googleMapEmbedUrl: b.googleMapEmbedUrl,
          maxPax: b.maxPax,
          ...policy,
          promoTextI18n: b.promoTextI18n,
          operatingHours: b.operatingHours.map((h) => ({
            dayOfWeek: h.dayOfWeek,
            isClosed: h.isClosed,
            openTime: toHHMM(h.openTime),
            closeTime: toHHMM(h.closeTime),
            breakStartTime: h.breakStartTime ? toHHMM(h.breakStartTime) : null,
            breakEndTime: h.breakEndTime ? toHHMM(h.breakEndTime) : null,
          })),
        })),
      };
    },
  );
};
