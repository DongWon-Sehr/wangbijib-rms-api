import { describe, expect, it } from 'vitest';
import { isEmbeddable } from './external-report.js';

const fake = (res: Partial<Response> | Error) => (async () => {
  if (res instanceof Error) throw res;
  return { ok: true, url: 'https://script.google.com/x/exec', headers: new Headers(), ...res } as Response;
}) as typeof fetch;

describe('isEmbeddable', () => {
  it('accepts a 2xx page without X-Frame-Options', async () => {
    expect(await isEmbeddable('https://script.google.com/x/exec', fake({}))).toBe(true);
  });
  it('rejects an error status, a sign-in redirect, a frame ban and a network failure', async () => {
    expect(await isEmbeddable('u', fake({ ok: false }))).toBe(false);
    expect(await isEmbeddable('u', fake({ url: 'https://accounts.google.com/ServiceLogin' }))).toBe(false);
    expect(await isEmbeddable('u', fake({ headers: new Headers({ 'X-Frame-Options': 'SAMEORIGIN' }) }))).toBe(false);
    expect(await isEmbeddable('u', fake(new Error('timeout')))).toBe(false);
  });
});
