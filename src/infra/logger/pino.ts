import type { FastifyServerOptions } from 'fastify';
import type { Env } from '../../config/env.js';

// Same list as security-rbac-and-privacy-policy.md section 5.
export const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-booking-session"]',
  'res.headers["set-cookie"]',
  ...[
    'guestEmail', 'guest_email', 'guestPhone', 'guest_phone', 'guestName', 'guest_name',
    'email', 'phone', 'manageToken', 'manage_token', 'turnstileToken', 'turnstile_token',
    'token', 'password', 'secret', 'apiKey', 'api_key',
  ].map((k) => `*.${k}`),
];

export function loggerOptions(env: Pick<Env, 'LOG_LEVEL'>): FastifyServerOptions['logger'] {
  return {
    level: env.LOG_LEVEL,
    redact: { paths: redactPaths, censor: '[REDACTED]' },
  };
}
