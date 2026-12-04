import type { Env } from '../config/env.js';
import type { BotProtectionPort } from '../ports/bot-protection.port.js';
import type { ClockPort } from '../ports/clock.port.js';
import type { OAuthPort } from '../ports/oauth.port.js';
import { SystemClockAdapter } from './clock/system-clock.adapter.js';
import { HttpOAuthAdapter } from './oauth/oauth.adapter.js';
import { BypassBotProtectionAdapter, TurnstileAdapter } from './turnstile/turnstile.adapter.js';

export interface AppAdapters {
  clock: ClockPort;
  botProtection: BotProtectionPort;
  oauth: OAuthPort;
}

// Fail-closed adapter for dev/prod if TURNSTILE_SECRET_KEY is unset.
const failClosedBotProtection: BotProtectionPort = {
  async verify() {
    return { ok: false, errorCodes: ['turnstile-secret-not-configured'] };
  },
};

export function createAdapters(env: Env): AppAdapters {
  const clock: ClockPort = new SystemClockAdapter();
  const botProtection: BotProtectionPort = env.TURNSTILE_SECRET_KEY
    ? new TurnstileAdapter(env.TURNSTILE_SECRET_KEY)
    : env.APP_ENV === 'local'
      ? new BypassBotProtectionAdapter()
      : failClosedBotProtection;

  const oauth: OAuthPort = new HttpOAuthAdapter(env);

  return { clock, botProtection, oauth };
}
