import { Writable } from 'node:stream';
import pino from 'pino';
import { expect, it } from 'vitest';
import { redactPaths } from './pino.js';

it('redacts PII and secrets before logging', () => {
  const lines: string[] = [];
  const out = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  const log = pino({ redact: { paths: redactPaths, censor: '[REDACTED]' } }, out);
  log.info({ body: { guestEmail: 'a@b.com', guestPhone: '+821012345678', pax: 4 }, req: { headers: { cookie: 'sid=1', 'x-booking-session': 's' } } });
  const rec = JSON.parse(lines[0]!);
  expect(rec.body).toEqual({ guestEmail: '[REDACTED]', guestPhone: '[REDACTED]', pax: 4 });
  expect(rec.req.headers).toEqual({ cookie: '[REDACTED]', 'x-booking-session': '[REDACTED]' });
});
