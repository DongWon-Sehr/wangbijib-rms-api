import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BOOKING_SESSION_TTL_MS } from '../../config/constants.js';
import { UnauthorizedError } from './errors.js';

const DOMAIN_PREFIX = 'booking-session:';

function sign(secret: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${DOMAIN_PREFIX}${payload}`).digest();
}

export interface BookingSessionTokenResult {
  bookingSessionToken: string;
  expiresAt: string;
}

// Stateless HMAC token (reservation-api.md 4.1.1). Not bound to IP for mobile network switches.
export function issueBookingSessionToken(secret: string, now: Date): BookingSessionTokenResult {
  const expiresAtMs = now.getTime() + BOOKING_SESSION_TTL_MS;
  const nonce = randomBytes(12).toString('base64url');
  const payload = `${expiresAtMs}:${nonce}`;
  const encodedPayload = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = sign(secret, payload).toString('base64url');
  return {
    bookingSessionToken: `${encodedPayload}.${sig}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function verifyBookingSessionToken(secret: string, token: string | undefined, now: Date): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encodedPayload, encodedSig] = parts;
  if (!encodedPayload || !encodedSig) return false;

  let payload: string;
  let actualSig: Buffer;
  try {
    payload = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    actualSig = Buffer.from(encodedSig, 'base64url');
  } catch {
    return false;
  }

  const expectedSig = sign(secret, payload);
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return false;
  }

  const sep = payload.indexOf(':');
  if (sep <= 0) return false;
  const expiresAtMs = Number(payload.slice(0, sep));
  if (!Number.isFinite(expiresAtMs)) return false;

  return expiresAtMs > now.getTime();
}

export function assertBookingSession(secret: string, token: string | undefined, now: Date): void {
  if (!verifyBookingSessionToken(secret, token, now)) {
    throw new UnauthorizedError(
      'Valid X-Booking-Session header is required.',
      'BOOKING_SESSION_REQUIRED',
    );
  }
}
