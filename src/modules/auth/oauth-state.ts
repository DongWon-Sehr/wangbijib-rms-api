import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthProvider } from '../../infra/db/schema/admin.js';

const OAUTH_STATE_TTL_SEC = 10 * 60; // 10 minutes

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`oauth-state:${payload}`).digest('base64url');
}

export function issueOAuthState(
  provider: OAuthProvider,
  nowMs: number,
  appSecret: string,
): { state: string; maxAgeSec: number } {
  const nonce = randomBytes(16).toString('base64url');
  const exp = Math.floor(nowMs / 1000) + OAUTH_STATE_TTL_SEC;
  const payload = `${provider}.${nonce}.${exp}`;
  const sig = sign(payload, appSecret);
  return { state: `${payload}.${sig}`, maxAgeSec: OAUTH_STATE_TTL_SEC };
}

export function verifyOAuthState(
  state: string,
  expectedProvider: OAuthProvider,
  nowMs: number,
  appSecret: string,
): boolean {
  const parts = state.split('.');
  if (parts.length !== 4) return false;
  const [provider, nonce, expStr, sig] = parts as [string, string, string, string];
  if (provider !== expectedProvider || !nonce || !expStr || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isInteger(exp) || exp * 1000 < nowMs) return false;

  const expectedSig = sign(`${provider}.${nonce}.${expStr}`, appSecret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  return a.length === b.length && timingSafeEqual(a, b);
}
