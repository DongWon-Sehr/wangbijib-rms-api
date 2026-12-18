import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type App } from './app.js';
import { loadEnv } from './config/env.js';
import { fixtureEnvSource } from './config/fixture-env.js';
import { getRequestContext } from './infra/context/request-context.js';
import { ConflictError } from './infra/http/errors.js';

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function make(checkDb = async () => true, envOverrides: NodeJS.ProcessEnv = {}) {
  app = await buildApp({ env: loadEnv({ ...fixtureEnvSource, ...envOverrides }), checkDb, logger: false });
  return app;
}

describe('GET /health', () => {
  it('serves the mail logo to other origins', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/assets/brand/wangbijib-logo.png' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.rawPayload.subarray(1, 4).toString()).toBe('PNG');
  });

  it('serves the BIMI logo as SVG Tiny PS', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/assets/brand/wangbijib-bimi.svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/svg+xml');
    expect(res.headers['cache-control']).toBe('public, max-age=86400');
    expect(res.body).toContain('<svg');
    expect(res.body).toContain('baseProfile="tiny-ps"');
  });

  it.each([
    '%2e%2e%2f%2e%2e%2fpackage.json',
    '..%2f..%2f..%2fpackage.json',
    '..%5c..%5cpackage.json',
    '.hidden.png',
    'wangbijib-logo.txt',
    'missing.png',
    'sub/wangbijib-logo.png',
  ])('404s brand asset %s', async (file) => {
    const res = await (await make()).inject({ method: 'GET', url: `/api/v1/assets/brand/${file}` });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 200 when the DB is reachable', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'ok', db: 'connected', version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
  });

  it('returns 503 when the DB check fails or throws', async () => {
    const res = await (await make(async () => { throw new Error('down'); })).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().data).toMatchObject({ status: 'error', db: 'disconnected' });
  });
});

describe('error envelope', () => {
  it('wraps unknown routes as 404 NOT_FOUND with requestId', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: 'NOT_FOUND' });
    expect(res.json().error.requestId).toMatch(/^req_/);
  });

  it('maps Zod validation errors to 400 VALIDATION_ERROR with field paths', async () => {
    const a = await make();
    a.post('/t', { schema: { body: z.object({ guestName: z.string().min(2) }) } }, async () => ({ ok: true }));
    const res = await a.inject({ method: 'POST', url: '/t', payload: { guestName: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.details.issues[0].field).toBe('guestName');
  });

  it('serializes DomainError with its status, code and details', async () => {
    const a = await make();
    a.get('/t', async () => { throw new ConflictError('SLOT_FULL', 'Slot full.', { slotTime: '18:30' }); });
    const res = await a.inject({ method: 'GET', url: '/t' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'SLOT_FULL', details: { slotTime: '18:30' } });
  });

  it('hides internal errors behind 500 INTERNAL_ERROR', async () => {
    const a = await make();
    a.get('/t', async () => { throw new Error('secret db detail'); });
    const res = await a.inject({ method: 'GET', url: '/t' });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  });
});

describe('request context', () => {
  it('exposes requestId to handlers via AsyncLocalStorage', async () => {
    const a = await make();
    a.get('/t', async (req) => {
      await new Promise((r) => setTimeout(r, 1));
      return { same: getRequestContext()?.requestId === req.id };
    });
    const res = await a.inject({ method: 'GET', url: '/t' });
    expect(res.json()).toEqual({ same: true });
  });
});

describe('openapi.json', () => {
  it('is served outside prod and hidden in prod', async () => {
    const local = await (await make()).inject({ method: 'GET', url: '/openapi.json' });
    expect(local.statusCode).toBe(200);
    expect(local.json().paths).toHaveProperty('/health');
    await app?.close();
    const prod = await (
      await make(async () => true, { APP_ENV: 'prod', PAYPAL_ENV: 'live', TURNSTILE_SECRET_KEY: 'ts', PAYPAL_CLIENT_ID: 'c', PAYPAL_CLIENT_SECRET: 'cs', PAYPAL_WEBHOOK_ID: 'w', EMAIL_API_KEY: 'k', EMAIL_WEBHOOK_SECRET: 's', TELEGRAM_BOT_TOKEN: 't' })
    ).inject({ method: 'GET', url: '/openapi.json' });
    expect(prod.statusCode).toBe(404);
  });
});
