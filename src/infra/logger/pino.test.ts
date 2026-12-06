import { Writable } from 'node:stream';
import Fastify from 'fastify';
import pino from 'pino';
import { expect, it } from 'vitest';
import { loggerOptions, redactPaths } from './pino.js';

it('redacts PII and secrets before logging', () => {
  const lines: string[] = [];
  const out = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  const log = pino({ redact: { paths: redactPaths, censor: '[REDACTED]' } }, out);
  log.info({ body: { guestEmail: 'a@b.com', guestPhone: '+821012345678', pax: 4 }, req: { headers: { cookie: 'sid=1', 'x-booking-session': 's' } } });
  const rec = JSON.parse(lines[0]!);
  expect(rec.body).toEqual({ guestEmail: '[REDACTED]', guestPhone: '[REDACTED]', pax: 4 });
  expect(rec.req.headers).toEqual({ cookie: '[REDACTED]', 'x-booking-session': '[REDACTED]' });
});

it('masks manage tokens in logged request URLs', async () => {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  const app = Fastify({ logger: { ...loggerOptions({ LOG_LEVEL: 'info' }), stream } });
  app.all('/api/v1/public/manage/*', async () => ({ ok: true }));
  await app.inject({ method: 'GET', url: '/api/v1/public/manage/SECRETTOKEN.1.SIG' });
  await app.inject({ method: 'POST', url: '/api/v1/public/manage/SECRETTOKEN.1.SIG/cancel' });
  await app.inject({ method: 'POST', url: '/api/v1/public/manage/lookup' });
  await app.close();

  const urls = lines.map((l) => JSON.parse(l)).filter((r) => r.req).map((r) => r.req.url);
  expect(urls).toEqual([
    '/api/v1/public/manage/[REDACTED]',
    '/api/v1/public/manage/[REDACTED]/cancel',
    '/api/v1/public/manage/lookup',
  ]);
  expect(lines.join('')).not.toContain('SECRETTOKEN');
});
