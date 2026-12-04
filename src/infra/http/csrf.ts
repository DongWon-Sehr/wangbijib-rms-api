import type { FastifyRequest } from 'fastify';
import { ForbiddenError } from './errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Enforce Origin/Referer allowlist on cookie-authenticated state-changing admin requests (reservation-api.md 5.1).
export function assertCsrfOrigin(req: FastifyRequest, allowedOrigin: string): void {
  if (SAFE_METHODS.has(req.method)) return;
  const expected = allowedOrigin.replace(/\/$/, '');

  const origin = req.headers.origin;
  if (origin) {
    if (origin.replace(/\/$/, '') !== expected) {
      throw new ForbiddenError('Invalid request origin.', 'CSRF_ORIGIN_MISMATCH');
    }
    return;
  }

  const referer = req.headers.referer;
  if (referer) {
    try {
      if (new URL(referer).origin === expected) return;
    } catch {
      // fall through
    }
    throw new ForbiddenError('Invalid request referer.', 'CSRF_ORIGIN_MISMATCH');
  }

  throw new ForbiddenError('Origin header is required.', 'CSRF_ORIGIN_REQUIRED');
}
