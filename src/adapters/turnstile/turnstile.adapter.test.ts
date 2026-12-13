import { describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createAdapters } from '../index.js';
import { BypassBotProtectionAdapter, TurnstileAdapter } from './turnstile.adapter.js';

describe('TurnstileAdapter', () => {
  it('verifies a valid token and forwards remoteip', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = init?.body as URLSearchParams;
      expect(body.get('secret')).toBe('secret-key');
      expect(body.get('response')).toBe('tok-123');
      expect(body.get('remoteip')).toBe('203.0.113.10');
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const adapter = new TurnstileAdapter('secret-key', fetchMock);
    expect(await adapter.verify('  tok-123  ', '203.0.113.10')).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects empty or whitespace tokens without calling fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const adapter = new TurnstileAdapter('secret-key', fetchMock);

    expect(await adapter.verify('')).toEqual({ ok: false, errorCodes: ['missing-input-response'] });
    expect(await adapter.verify('   ')).toEqual({ ok: false, errorCodes: ['missing-input-response'] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns Cloudflare error codes on verification failure', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }), {
          status: 200,
        }),
    );
    const adapter = new TurnstileAdapter('secret-key', fetchMock);
    expect(await adapter.verify('dup-tok')).toEqual({
      ok: false,
      errorCodes: ['timeout-or-duplicate'],
    });
  });

  it('handles non-2xx HTTP status, malformed JSON, network failure, and timeout safely', async () => {
    const httpErr = new TurnstileAdapter(
      'secret-key',
      vi.fn<typeof fetch>(async () => new Response('down', { status: 503 })),
    );
    expect(await httpErr.verify('tok')).toEqual({ ok: false, errorCodes: ['http-503'] });

    const badJson = new TurnstileAdapter(
      'secret-key',
      vi.fn<typeof fetch>(async () => new Response('<html>oops</html>', { status: 200 })),
    );
    expect(await badJson.verify('tok')).toEqual({ ok: false, errorCodes: ['network-error'] });

    const netErr = new TurnstileAdapter(
      'secret-key',
      vi.fn<typeof fetch>(async () => {
        throw new Error('ECONNRESET');
      }),
    );
    expect(await netErr.verify('tok')).toEqual({ ok: false, errorCodes: ['network-error'] });

    const timeoutErr = new TurnstileAdapter(
      'secret-key',
      vi.fn<typeof fetch>(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }),
    );
    expect(await timeoutErr.verify('tok')).toEqual({ ok: false, errorCodes: ['timeout'] });
  });
});

describe('BypassBotProtectionAdapter and createAdapters env policy', () => {
  it('BypassBotProtectionAdapter allows non-empty tokens and rejects blank ones', async () => {
    const bypass = new BypassBotProtectionAdapter();
    expect(await bypass.verify('any-token')).toEqual({ ok: true });
    expect(await bypass.verify('   ')).toEqual({ ok: false, errorCodes: ['missing-input-response'] });
  });

  it('uses bypass in local without secret, and fails closed in dev/prod without secret', async () => {
    const localAdapters = createAdapters(loadEnv({ ...fixtureEnvSource, APP_ENV: 'local' }));
    expect(await localAdapters.botProtection.verify('tok')).toEqual({ ok: true });

    const devAdapters = createAdapters(loadEnv({ ...fixtureEnvSource, APP_ENV: 'dev' }));
    expect(await devAdapters.botProtection.verify('tok')).toEqual({
      ok: false,
      errorCodes: ['turnstile-secret-not-configured'],
    });

    const prodAdapters = createAdapters(
      loadEnv({
        ...fixtureEnvSource,
        APP_ENV: 'prod',
        PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'wh',
        EMAIL_API_KEY: 'ek',
        EMAIL_WEBHOOK_SECRET: 'whs',
        TELEGRAM_BOT_TOKEN: 'tg',
      }),
    );
    expect(await prodAdapters.botProtection.verify('tok')).toEqual({
      ok: false,
      errorCodes: ['turnstile-secret-not-configured'],
    });
  });
});
