import { describe, expect, it } from 'vitest';
import { fetchBrevoBody, matchAltBranch } from './backfill-email-alt-branch.js';

const all = [
  { id: 'own', address: '1 Own-ro', nameEn: 'Myeongdong' },
  { id: 'central', address: '2 Central-ro', nameEn: 'Myeongdong Central' },
  { id: 'jongno', address: '3 Jongno & Co', nameEn: 'Jongno' },
];

describe('matchAltBranch', () => {
  it('picks the other branch by its (escaped) address, ignoring the own branch', () => {
    expect(matchAltBranch('<p>Myeongdong · 1 Own-ro</p><p>3 Jongno &amp; Co</p>', 'own', all)?.id).toBe('jongno');
  });
  it('falls back to the English name; a shorter name inside a longer one is not a separate hit', () => {
    expect(matchAltBranch('<p>Move to Myeongdong Central?</p>', 'jongno', all)?.id).toBe('central');
  });
  it('leaves ambiguous or missing bodies empty', () => {
    expect(matchAltBranch('<p>2 Central-ro or 3 Jongno &amp; Co</p>', 'own', all)).toBeNull();
    expect(matchAltBranch('<p>nothing</p>', 'own', all)).toBeNull();
  });
});

describe('fetchBrevoBody', () => {
  it('looks up the uuid by message id in a date window, then reads the body', async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      const json = url.includes('messageId=') ? { transactionalEmails: [{ uuid: 'u-1' }] } : { body: '<p>hi</p>' };
      return new Response(JSON.stringify(json), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fetchBrevoBody('k', '<m@x>', new Date('2026-12-22T05:00:00Z'), fake)).toBe('<p>hi</p>');
    expect(urls[0]).toContain('messageId=%3Cm%40x%3E&startDate=2026-12-21&endDate=2026-12-23');
    expect(urls[1]).toBe('https://api.brevo.com/v3/smtp/emails/u-1');
  });
  it('never asks Brevo for an endDate after today', async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ transactionalEmails: [] }), { status: 200 });
    }) as typeof fetch;
    await fetchBrevoBody('k', 'm', new Date(), fake);
    expect(urls[0]).toContain(`endDate=${new Date().toISOString().slice(0, 10)}`);
  });

  it('returns null when Brevo no longer has the mail', async () => {
    const fake = (async () => new Response(JSON.stringify({ transactionalEmails: [] }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchBrevoBody('k', 'm', new Date(), fake)).toBeNull();
  });
});
