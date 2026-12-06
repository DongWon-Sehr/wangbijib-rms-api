import type { FastifyRequest, FastifyServerOptions } from 'fastify';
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

// Manage tokens live in the URL path (/public/manage/:token/...), so the logged req.url must be masked too.
const MANAGE_TOKEN_IN_PATH = /(\/manage\/)(?!(?:lookup|resend-link)(?:[/?#]|$))[^/?#]+/;

export function redactUrl(url: string): string {
  return url.replace(MANAGE_TOKEN_IN_PATH, '$1[REDACTED]');
}

export function loggerOptions(env: Pick<Env, 'LOG_LEVEL'>) {
  return {
    level: env.LOG_LEVEL,
    redact: { paths: redactPaths, censor: '[REDACTED]' },
    serializers: {
      req: (req: FastifyRequest) => ({
        method: req.method,
        url: redactUrl(req.url),
        host: req.host,
        remoteAddress: req.ip,
        remotePort: req.socket?.remotePort ?? 0,
      }),
    },
  } satisfies FastifyServerOptions['logger'];
}
