import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from './env.js';
import { fixtureEnvSource } from './fixture-env.js';

describe('loadEnv', () => {
  it('parses a valid local env with defaults', () => {
    const env = loadEnv(fixtureEnvSource);
    expect(env.PORT).toBe(3000);
    expect(env.TRUST_PROXY).toBe(false);
    expect(env.EMAIL_DRY_RUN).toBe(true);
  });

  it('parses booleans', () => {
    const env = loadEnv({ ...fixtureEnvSource, TRUST_PROXY: 'true' });
    expect(env.TRUST_PROXY).toBe(true);
  });

  it('fails when APP_SECRET is shorter than 32 chars', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_SECRET: 'short' })).toThrow(EnvError);
  });

  it('blocks PAYPAL_ENV=live outside prod', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'dev', PAYPAL_ENV: 'live' })).toThrow(/only allowed/);
  });

  it('requires prod secrets when APP_ENV=prod', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'prod' })).toThrow(
      /PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID, EMAIL_API_KEY, EMAIL_WEBHOOK_SECRET, TELEGRAM_BOT_TOKEN/,
    );
    const env = loadEnv({
      ...fixtureEnvSource,
      APP_ENV: 'prod',
      PAYPAL_ENV: 'live',
      PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'w',
      EMAIL_API_KEY: 'k',
      EMAIL_WEBHOOK_SECRET: 's',
      TELEGRAM_BOT_TOKEN: 't',
      TURNSTILE_SECRET_KEY: 'ts',
    });
    expect(env.PAYPAL_ENV).toBe('live');
    expect(env.DEV_LOGIN_ENABLED).toBe(false);
  });

  it('allows DEV_LOGIN_ENABLED only with APP_ENV=local', () => {
    expect(loadEnv({ ...fixtureEnvSource, DEV_LOGIN_ENABLED: 'true' }).DEV_LOGIN_ENABLED).toBe(true);
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'dev', DEV_LOGIN_ENABLED: 'true' })).toThrow(/DEV_LOGIN_ENABLED/);
    expect(() =>
      loadEnv({
        ...fixtureEnvSource,
        APP_ENV: 'prod',
        DEV_LOGIN_ENABLED: 'true',
        PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'w',
        EMAIL_API_KEY: 'k',
        EMAIL_WEBHOOK_SECRET: 's',
        TELEGRAM_BOT_TOKEN: 't',
      }),
    ).toThrow(/DEV_LOGIN_ENABLED/);
  });

  it('prod refuses sandbox PayPal, missing Turnstile and test or webhook-less Stripe keys', () => {
    const prod = {
      ...fixtureEnvSource,
      APP_ENV: 'prod',
      PAYPAL_ENV: 'live',
      PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'w',
      EMAIL_API_KEY: 'k', EMAIL_WEBHOOK_SECRET: 's', TELEGRAM_BOT_TOKEN: 't', TURNSTILE_SECRET_KEY: 'ts',
    };
    expect(() => loadEnv({ ...prod, PAYPAL_ENV: 'sandbox' })).toThrow(/PAYPAL_ENV=live/);
    expect(() => loadEnv({ ...prod, TURNSTILE_SECRET_KEY: '' })).toThrow(/TURNSTILE_SECRET_KEY/);
    expect(() => loadEnv({ ...prod, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec' })).toThrow(/live STRIPE_SECRET_KEY/);
    expect(() => loadEnv({ ...prod, STRIPE_SECRET_KEY: 'sk_live_x' })).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(loadEnv({ ...prod, STRIPE_SECRET_KEY: 'rk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec' }).STRIPE_SECRET_KEY).toBe('rk_live_x');
    // The pre-opening $2 live test stays allowed in prod (warned at boot, not refused).
    expect(loadEnv({ ...prod, PAYMENT_TEST_EMAILS: 'a@x.com' }).PAYMENT_TEST_EMAILS).toEqual(['a@x.com']);
  });

  it('requires a whole-dollar PAYMENT_TEST_DEPOSIT_USD', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, PAYMENT_TEST_DEPOSIT_USD: '2.5' })).toThrow(/PAYMENT_TEST_DEPOSIT_USD/);
    expect(() => loadEnv({ ...fixtureEnvSource, PAYMENT_TEST_DEPOSIT_USD: '0' })).toThrow(/PAYMENT_TEST_DEPOSIT_USD/);
  });

  it('has no defaults: every non-optional key must be set', () => {
    for (const key of ['NODE_ENV', 'PORT', 'TZ', 'LOG_LEVEL', 'TRUST_PROXY', 'PAYPAL_ENV', 'PAYMENT_TEST_DEPOSIT_USD', 'EMAIL_DRY_RUN', 'DEV_LOGIN_ENABLED']) {
      const { [key]: _omit, ...rest } = fixtureEnvSource;
      expect(() => loadEnv(rest), key).toThrow(EnvError);
      expect(() => loadEnv({ ...fixtureEnvSource, [key]: '' }), `${key} empty`).toThrow(EnvError);
    }
  });

  it('parses PAYMENT_TEST_EMAILS into a normalized list', () => {
    const empty = loadEnv(fixtureEnvSource);
    expect(empty.PAYMENT_TEST_EMAILS).toEqual([]);
    expect(empty.PAYMENT_TEST_DEPOSIT_USD).toBe(2);
    const env = loadEnv({ ...fixtureEnvSource, PAYMENT_TEST_EMAILS: ' A@X.com, ,b@y.com ' });
    expect(env.PAYMENT_TEST_EMAILS).toEqual(['a@x.com', 'b@y.com']);
    expect(() => loadEnv({ ...fixtureEnvSource, PAYMENT_TEST_DEPOSIT_USD: '1.5' })).toThrow(EnvError);
    expect(() => loadEnv({ ...fixtureEnvSource, PAYMENT_TEST_DEPOSIT_USD: '0' })).toThrow(EnvError);
  });
});
