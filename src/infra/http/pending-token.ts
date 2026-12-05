import { createHmac, timingSafeEqual } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sign(secret: string, reservationId: string): Buffer {
  return createHmac('sha256', secret).update(`pending-hold:${reservationId}`).digest();
}

// Stateless HMAC pending-hold token (reservation-api.md 4.3.1). No expiry inside: it only works while the
// row is a live PENDING_PAYMENT hold, which ends within PAYMENT_TTL_MINUTES.
export function issuePendingToken(secret: string, reservationId: string): string {
  const encodedId = Buffer.from(reservationId, 'utf8').toString('base64url');
  return `${encodedId}.${sign(secret, reservationId).toString('base64url')}`;
}

// Returns the bound reservation id, or null when the token is malformed or forged.
export function verifyPendingToken(secret: string, token: string | null | undefined): string | null {
  if (!token) return null;
  const [encodedId, encodedSig, extra] = token.split('.');
  if (!encodedId || !encodedSig || extra !== undefined) return null;
  const reservationId = Buffer.from(encodedId, 'base64url').toString('utf8');
  if (!UUID_RE.test(reservationId)) return null;
  const actual = Buffer.from(encodedSig, 'base64url');
  const expected = sign(secret, reservationId);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? reservationId : null;
}
