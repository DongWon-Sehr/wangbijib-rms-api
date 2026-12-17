import type { FastifyInstance } from 'fastify';

const ALLOW_METHODS = 'GET, POST, PATCH, PUT, DELETE, OPTIONS';
const ALLOW_HEADERS = 'Content-Type, Idempotency-Key, X-Booking-Session, X-Manage-Token';
// Booking reads `Date` to correct its PayPal payment countdown for client clock skew.
const EXPOSE_HEADERS = 'Date';

// Explicit Origin allowlist CORS (reservation-api.md 11.1).
export function registerCors(app: FastifyInstance, allowedOrigins: string[]): void {
  const allowed = new Set(allowedOrigins.map((o) => o.replace(/\/$/, '')));

  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin) return;
    reply.header('Vary', 'Origin');
    if (!allowed.has(origin)) {
      if (req.method === 'OPTIONS') {
        return reply.status(204).send();
      }
      return;
    }

    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Access-Control-Allow-Credentials', 'true');
    reply.header('Access-Control-Allow-Methods', ALLOW_METHODS);
    reply.header('Access-Control-Allow-Headers', ALLOW_HEADERS);
    reply.header('Access-Control-Max-Age', '600');
    reply.header('Access-Control-Expose-Headers', EXPOSE_HEADERS);

    if (req.method === 'OPTIONS') {
      return reply.status(204).send();
    }
  });
}
