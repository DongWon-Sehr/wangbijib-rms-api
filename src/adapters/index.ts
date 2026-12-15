import type { Env } from '../config/env.js';
import type { BotProtectionPort } from '../ports/bot-protection.port.js';
import type { ClockPort } from '../ports/clock.port.js';
import type { EmailProviderPort } from '../ports/email.port.js';
import type { OAuthPort } from '../ports/oauth.port.js';
import type { PaymentProviderPort } from '../ports/payment.port.js';
import type { TelegramNotifierPort } from '../ports/telegram.port.js';
import { SystemClockAdapter } from './clock/system-clock.adapter.js';
import { BrevoEmailAdapter, DevGuardEmailAdapter } from './email/brevo.adapter.js';
import { HttpOAuthAdapter } from './oauth/oauth.adapter.js';
import { FakePaymentAdapter, PayPalPaymentAdapter } from './paypal/paypal.adapter.js';
import { RoutingPaymentAdapter } from './payment-router.js';
import { StripePaymentAdapter } from './stripe/stripe.adapter.js';
import { DevGuardTelegramAdapter, TelegramBotAdapter } from './telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter, TurnstileAdapter } from './turnstile/turnstile.adapter.js';

export interface AppAdapters {
  clock: ClockPort;
  botProtection: BotProtectionPort;
  oauth: OAuthPort;
  email: EmailProviderPort;
  telegram: TelegramNotifierPort;
  payment: PaymentProviderPort;
  /** Connection check per provider whose keys are set; absent = not configured. Default: PayPal only, no check. */
  paymentChecks?: Partial<Record<'paypal' | 'stripe', () => Promise<void>>>;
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

  const rawEmail = env.EMAIL_API_KEY
    ? new BrevoEmailAdapter(env.EMAIL_API_KEY, env.EMAIL_FROM, env.EMAIL_REPLY_TO)
    : null;
  const email: EmailProviderPort =
    env.APP_ENV === 'prod' && rawEmail
      ? rawEmail
      : new DevGuardEmailAdapter(rawEmail, env.EMAIL_DRY_RUN);

  const rawTelegram = env.TELEGRAM_BOT_TOKEN
    ? new TelegramBotAdapter(env.TELEGRAM_BOT_TOKEN)
    : null;
  const telegram: TelegramNotifierPort =
    env.APP_ENV === 'prod' && rawTelegram
      ? rawTelegram
      : new DevGuardTelegramAdapter(
          rawTelegram,
          env.TELEGRAM_CHAT_ID_TEST,
          env.APP_ENV === 'local' ? '[LOCAL]' : '[DEV]',
        );

  const paypal =
    env.PAYPAL_CLIENT_ID && env.PAYPAL_CLIENT_SECRET
      ? new PayPalPaymentAdapter(env.PAYPAL_ENV, env.PAYPAL_CLIENT_ID, env.PAYPAL_CLIENT_SECRET)
      : null;
  const stripe = env.STRIPE_SECRET_KEY ? new StripePaymentAdapter(env.STRIPE_SECRET_KEY) : null;
  const primary: PaymentProviderPort = paypal ?? new FakePaymentAdapter();
  const payment: PaymentProviderPort = new RoutingPaymentAdapter(primary, stripe);

  return {
    clock,
    botProtection,
    oauth,
    email,
    telegram,
    payment,
    paymentChecks: {
      // Without PayPal keys (local) the fake adapter stands in and always passes.
      paypal: paypal ? () => paypal.checkConnection() : async () => {},
      ...(stripe ? { stripe: () => stripe.checkConnection() } : {}),
    },
  };
}
