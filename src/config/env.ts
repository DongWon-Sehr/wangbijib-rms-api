import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

const optional = z.string().optional().transform((v) => (v ? v : undefined));

// No defaults here: .env (or the container environment) is the only source of settings. .env.example lists every
// key; the `optional` ones may be left empty (feature off).
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']),
  APP_ENV: z.enum(['local', 'dev', 'prod']),
  PORT: z.coerce.number().int().positive(),
  TZ: z.string().min(1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
  TRUST_PROXY: bool,
  APP_SECRET: z.string().min(32),
  MANAGE_TOKEN_SECRET: z.string().min(32),

  BOOKING_ORIGIN: z.url(),
  // This API's public base URL incl. /api/v1 (same value as the apps' VITE_API_BASE_URL). Mail clients fetch the
  // brand logo from it.
  API_BASE_URL: z.url(),
  CONSOLE_ORIGIN: z.url(),
  COOKIE_DOMAIN: z.string().min(1),
  SESSION_COOKIE_NAME: z.string().min(1),

  DATABASE_URL: z.string().min(1),

  BOOTSTRAP_ADMIN_EMAIL: optional,
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  GOOGLE_REDIRECT_URI: optional,
  KAKAO_CLIENT_ID: optional,
  KAKAO_CLIENT_SECRET: optional,
  KAKAO_REDIRECT_URI: optional,

  PAYPAL_ENV: z.enum(['sandbox', 'live']),
  PAYPAL_CLIENT_ID: optional,
  PAYPAL_CLIENT_SECRET: optional,
  PAYPAL_WEBHOOK_ID: optional,
  // Stripe is optional everywhere: without the secret key it cannot be switched on in the console.
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  // Real-card test only: these guest emails get PAYMENT_TEST_DEPOSIT_USD instead of the tier deposit (from the deposit threshold).
  PAYMENT_TEST_EMAILS: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)),
  // Whole dollars: the deposit amount is an integer in the API responses.
  PAYMENT_TEST_DEPOSIT_USD: z.coerce.number().int().positive(),

  EMAIL_API_KEY: optional,
  EMAIL_FROM: z.string().min(1),
  EMAIL_REPLY_TO: z.email(),
  EMAIL_WEBHOOK_SECRET: optional,
  EMAIL_DRY_RUN: bool,

  TURNSTILE_SECRET_KEY: optional,
  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_CHAT_ID_TEST: optional,
  DATA_GO_KR_SERVICE_KEY: optional,
  // Web Push to the console home-screen app (npx web-push generate-vapid-keys). All three or push stays off.
  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: optional,

  // QA/E2E only: enables POST /api/v1/admin/auth/dev-login. Rejected unless APP_ENV=local.
  DEV_LOGIN_ENABLED: bool,
});

export type Env = z.infer<typeof envSchema>;

export class EnvError extends Error {}

// Boot-time fail-fast guards (backend-architecture.md 2.3).
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new EnvError(`Invalid environment:\n  ${fields.join('\n  ')}`);
  }
  const env = parsed.data;

  if (env.APP_ENV !== 'prod' && env.PAYPAL_ENV === 'live') {
    throw new EnvError('PAYPAL_ENV=live is only allowed when APP_ENV=prod');
  }
  if (env.DEV_LOGIN_ENABLED && env.APP_ENV !== 'local') {
    throw new EnvError('DEV_LOGIN_ENABLED=true is only allowed when APP_ENV=local');
  }
  if (env.APP_ENV === 'prod') {
    const required = ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID', 'EMAIL_API_KEY', 'EMAIL_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN'] as const;
    const missing = required.filter((k) => !env[k]);
    if (missing.length) throw new EnvError(`Missing required prod secrets: ${missing.join(', ')}`);
    if (env.PAYPAL_ENV !== 'live') throw new EnvError('APP_ENV=prod requires PAYPAL_ENV=live');
    if (!env.TURNSTILE_SECRET_KEY) throw new EnvError('APP_ENV=prod requires TURNSTILE_SECRET_KEY');
    if (env.STRIPE_SECRET_KEY) {
      // Restricted keys (rk_live_) are allowed; a test key (sk_test_/rk_test_) is not.
      if (!/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY)) throw new EnvError('APP_ENV=prod requires a live STRIPE_SECRET_KEY (sk_live_ or rk_live_)');
      if (!env.STRIPE_WEBHOOK_SECRET) throw new EnvError('APP_ENV=prod requires STRIPE_WEBHOOK_SECRET when STRIPE_SECRET_KEY is set');
    }
  }
  return env;
}
