import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from './env.js';
import { fixtureEnvSource } from './fixture-env.js';

describe('loadEnv', () => {
  it('parses a valid local env with defaults', () => {
    const env = loadEnv(fixtureEnvSource);
    expect(env.PORT).toBe(3000);
    expect(env.TRUST_PROXY).toBe(false);
    expect(env.EMAIL_DRY_RUN).toBe(true);
    expect(env.EMAIL_ALLOWLIST).toEqual([]);
  });

  it('parses booleans and csv lists', () => {
    const env = loadEnv({ ...fixtureEnvSource, TRUST_PROXY: 'true', EMAIL_ALLOWLIST: 'a@x.com, b@y.com' });
    expect(env.TRUST_PROXY).toBe(true);
    expect(env.EMAIL_ALLOWLIST).toEqual(['a@x.com', 'b@y.com']);
  });

  it('fails when APP_SECRET is shorter than 32 chars', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_SECRET: 'short' })).toThrow(EnvError);
  });

  it('blocks PAYPAL_ENV=live outside prod', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'dev', PAYPAL_ENV: 'live' })).toThrow(/only allowed/);
  });

  it('requires prod secrets when APP_ENV=prod', () => {
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'prod' })).toThrow(
      /PAYPAL_WEBHOOK_ID, EMAIL_API_KEY, TELEGRAM_BOT_TOKEN/,
    );
    const env = loadEnv({
      ...fixtureEnvSource,
      APP_ENV: 'prod',
      PAYPAL_ENV: 'live',
      PAYPAL_WEBHOOK_ID: 'w',
      EMAIL_API_KEY: 'k',
      TELEGRAM_BOT_TOKEN: 't',
    });
    expect(env.PAYPAL_ENV).toBe('live');
  });
});
