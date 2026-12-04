import type { BotProtectionPort, BotProtectionVerifyResult } from '../../ports/bot-protection.port.js';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

interface TurnstileApiResponse {
  success?: boolean;
  'error-codes'?: string[];
}

export class TurnstileAdapter implements BotProtectionPort {
  constructor(
    private readonly secretKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async verify(token: string, remoteIp?: string): Promise<BotProtectionVerifyResult> {
    const trimmed = token.trim();
    if (!trimmed) return { ok: false, errorCodes: ['missing-input-response'] };
    const body = new URLSearchParams({ secret: this.secretKey, response: trimmed });
    if (remoteIp) body.set('remoteip', remoteIp);

    try {
      const res = await this.fetchFn(VERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return { ok: false, errorCodes: [`http-${res.status}`] };
      const json = (await res.json()) as TurnstileApiResponse;
      return json.success
        ? { ok: true }
        : { ok: false, errorCodes: json['error-codes'] ?? ['verification-failed'] };
    } catch (err) {
      const code = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network-error';
      return { ok: false, errorCodes: [code] };
    }
  }
}

// Local-only fallback when TURNSTILE_SECRET_KEY is not configured.
export class BypassBotProtectionAdapter implements BotProtectionPort {
  async verify(token: string): Promise<BotProtectionVerifyResult> {
    return token.trim() ? { ok: true } : { ok: false, errorCodes: ['missing-input-response'] };
  }
}
