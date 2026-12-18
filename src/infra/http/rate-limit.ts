import type { FastifyReply } from 'fastify';
import type { ClockPort } from '../../ports/clock.port.js';
import { DomainError } from './errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitRule {
  scope: string;
  limit: number;
  windowMs: number;
}

// shortcut: in-memory per-process rate limiter; move to Redis/PG only if horizontally scaled beyond 1 API instance.
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly clock: ClockPort) {}

  consume(rule: RateLimitRule, key: string): { allowed: boolean; retryAfterSec: number } {
    const now = this.clock.now().getTime();
    if (this.buckets.size > 5_000) {
      for (const [k, b] of this.buckets) {
        if (b.resetAt <= now) this.buckets.delete(k);
      }
    }

    const bucketKey = `${rule.scope}:${key}`;
    const existing = this.buckets.get(bucketKey);
    if (!existing || existing.resetAt <= now) {
      this.buckets.set(bucketKey, { count: 1, resetAt: now + rule.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing.count >= rule.limit) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }

  enforce(rule: RateLimitRule, key: string, reply?: FastifyReply): void {
    const result = this.consume(rule, key);
    if (!result.allowed) {
      reply?.header('Retry-After', String(result.retryAfterSec));
      throw new DomainError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.', {
        retryAfterSeconds: result.retryAfterSec,
      });
    }
  }
}

// reservation-api.md 11.2
export const RATE_LIMITS = {
  publicBranchesIp: { scope: 'pub:branches:ip', limit: 120, windowMs: 60_000 },
  publicBookingPolicyIp: { scope: 'pub:policy:ip', limit: 120, windowMs: 60_000 },
  bookingSessionIp: { scope: 'pub:session:ip', limit: 10, windowMs: 10 * 60_000 },
  availabilityIp: { scope: 'pub:avail:ip', limit: 120, windowMs: 60_000 },
  availabilitySession: { scope: 'pub:avail:sess', limit: 60, windowMs: 60_000 },
  createReservationIp: { scope: 'pub:create:ip', limit: 10, windowMs: 10 * 60_000 },
  releasePendingIp: { scope: 'pub:release:ip', limit: 15, windowMs: 10 * 60_000 },
  manageTokenIp: { scope: 'pub:manage:ip', limit: 30, windowMs: 5 * 60_000 },
  resendLinkIp: { scope: 'pub:resend:ip', limit: 5, windowMs: 15 * 60_000 },
  resendLinkEmail: { scope: 'pub:resend:email', limit: 5, windowMs: 15 * 60_000 },
  resendLinkCooldown: { scope: 'pub:resend:cooldown', limit: 1, windowMs: 3 * 60_000 },
  lookupIp: { scope: 'pub:lookup:ip', limit: 5, windowMs: 15 * 60_000 },
  lookupCode: { scope: 'pub:lookup:code', limit: 5, windowMs: 15 * 60_000 },
  adminAuthIp: { scope: 'admin:auth:ip', limit: 20, windowMs: 15 * 60_000 },
  oauthStartIp: { scope: 'admin:oauth-start:ip', limit: 30, windowMs: 5 * 60_000 },
  adminSession: { scope: 'admin:session', limit: 300, windowMs: 60_000 },
  paymentAuthorizeIp: { scope: 'pub:payment:authorize:ip', limit: 15, windowMs: 10 * 60_000 },
} as const satisfies Record<string, RateLimitRule>;
