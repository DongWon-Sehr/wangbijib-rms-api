import { createHmac, timingSafeEqual } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sign(secret: string, reservationId: string, version: number): Buffer {
  return createHmac('sha256', secret).update(`${reservationId}:${version}`).digest();
}

// Stateless HMAC manage token (security-rbac-and-privacy-policy.md 3).
export function issueManageToken(secret: string, reservationId: string, version: number): string {
  const encodedId = Buffer.from(reservationId, 'utf8').toString('base64url');
  const sig = sign(secret, reservationId, version).toString('base64url');
  return `${encodedId}.${version}.${sig}`;
}

export interface ParsedManageToken {
  reservationId: string;
  version: number;
  signature: string;
}

export function parseManageToken(token: string): ParsedManageToken | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedId, versionStr, signature] = parts;
  if (!encodedId || !versionStr || !signature) return null;
  if (!/^[1-9]\d*$/.test(versionStr)) return null;

  let reservationId: string;
  try {
    reservationId = Buffer.from(encodedId, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!UUID_RE.test(reservationId)) return null;

  return { reservationId, version: Number(versionStr), signature };
}

export function verifyManageToken(
  secret: string,
  token: string,
  expectedReservationId: string,
  expectedVersion: number,
): boolean {
  const parsed = parseManageToken(token);
  if (!parsed) return false;
  if (parsed.reservationId !== expectedReservationId || parsed.version !== expectedVersion) {
    return false;
  }

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(parsed.signature, 'base64url');
  } catch {
    return false;
  }
  const expectedSig = sign(secret, expectedReservationId, expectedVersion);
  return actualSig.length === expectedSig.length && timingSafeEqual(actualSig, expectedSig);
}
