import { describe, expect, it } from 'vitest';
import { renderSeeded as renderSystemEmail } from '../../test-support/seeded-templates.js';
import { DevGuardEmailAdapter, FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { DevGuardTelegramAdapter, FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { suggestEmailCorrection } from './email-typo.js';
import { deriveEmailBounceStatus, deriveTelegramStatus } from './status-helper.js';
import {
  formatKoVisitDateTime,
  formatReservationTelegramText,
} from './templates.js';

describe('Stage 3 notification unit logic', () => {
  it('suggests corrections for 15 canonical domains within Damerau-Levenshtein <= 2', () => {
    expect(suggestEmailCorrection('john@gmial.com')).toBe('john@gmail.com');
    expect(suggestEmailCorrection('kim@navre.com')).toBe('kim@naver.com');
    expect(suggestEmailCorrection('user@icoud.com')).toBe('user@icloud.com');
    expect(suggestEmailCorrection('ok@gmail.com')).toBeNull();
    expect(suggestEmailCorrection('corp@custom-company-xyz.org')).toBeNull();
  });

  it('does not flag the same domain under another real country code', () => {
    expect(suggestEmailCorrection('jimmy1m34@yahoo.com.hk')).toBeNull();
    expect(suggestEmailCorrection('lee@yahoo.com.sg')).toBeNull();
    expect(suggestEmailCorrection('tom@yahoo.co.uk')).toBeNull();
    expect(suggestEmailCorrection('mei@yahoo.com.tq')).toBe('mei@yahoo.com.tw');
  });

  it('escapes HTML in email templates and blocks non-https URLs', () => {
    const rendered = renderSystemEmail('BOOKING_CONFIRMED', {
      customerName: '<script>alert(1)</script> Jane',
      pax: 4,
      reservationCode: 'WBJ-TEST01',
      reservationDate: '2026-12-25',
      reservationTime: '18:00',
      branchNameEn: 'Myeongdong Central',
      branchAddress: 'Seoul',
      branchGoogleLink: 'javascript:alert(1)',
      manageUrl: 'https://booking.wangbijib-restaurant.com/r/tok123',
      notes: '<b>Allergy</b>\nNo nuts',
    });
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
    expect(rendered.html).not.toContain('javascript:alert');
    expect(rendered.html).toContain('https://booking.wangbijib-restaurant.com/r/tok123');
    expect(rendered.html).toContain('&lt;b&gt;Allergy&lt;/b&gt;<br>No nuts');
  });

  it('formats Telegram message with internalNotes but never privateNotes or manageUrl', () => {
    const text = formatReservationTelegramText({
      title: '신규 예약',
      branchNameKo: '왕비집 종로점',
      reservationCode: 'WBJ-8K3P2M',
      reservedDate: '2026-12-25',
      slotTime: '19:00',
      pax: 6,
      guestName: 'Jane Doe',
      guestPhone: '+14155551234',
      depositStatus: 'NA',
      notes: 'Window seat',
      internalNotes: 'VIP guest',
    });
    expect(text.split('\n').slice(0, 3)).toEqual([
      '🟢 [종로점] 신규 예약',
      '- 예약번호: WBJ-8K3P2M',
      '- 방문일: 2026-12-25 (금) 7:00 PM',
    ]);
    expect(text).toContain('- 연락처: +1******1234');
    expect(text).toContain('- 관리자메모:\nVIP guest');
    expect(text).not.toContain('KST');
    expect(text).not.toContain('예약금');
    expect(text).not.toContain('+14155551234');
    expect(text).not.toContain('/r/');
  });

  it('shows the deposit line only for group bookings, escapes HTML and renders the console link text', () => {
    const base = {
      title: '예약 변경' as const,
      branchNameKo: '왕비집 명동점',
      reservationCode: 'WBJ-AAAAAA',
      reservedDate: '2026-12-07',
      slotTime: '18:30',
      guestName: 'Tom <b>&</b>',
      guestPhone: '+821012345678',
      notes: '<script>x</script>',
      consoleUrl: 'https://console.example.com/reservations?a=1&b="2"',
    };
    const eight = formatReservationTelegramText({ ...base, pax: 8, depositStatus: 'NA' });
    expect(eight).not.toContain('예약금');
    expect(eight).toContain('- 방문일: 2026-12-07 (월) 6:30 PM');
    expect(eight).toContain('- 이름: Tom &lt;b&gt;&amp;&lt;/b&gt;');
    expect(eight).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(eight).not.toContain('<script>');
    expect(eight).toContain(
      '<a href="https://console.example.com/reservations?a=1&amp;b=%222%22">예약 상세보기</a>',
    );

    const nine = formatReservationTelegramText({ ...base, pax: 9, depositStatus: 'AUTHORIZED', depositAmountUsd: 100 });
    expect(nine).toContain('- 예약금: 가승인 $100.00');
    const dep = (depositStatus: string, capturedAmountUsd?: number) =>
      formatReservationTelegramText({ ...base, pax: 9, depositStatus, depositAmountUsd: 100, capturedAmountUsd });
    expect(dep('CAPTURED', 50)).toContain('- 예약금: 부분 매입 ($100.00 중 $50.00)');
    expect(dep('CAPTURED', 100)).toContain('- 예약금: 매입 $100.00');
    for (const s of ['VOIDED', 'EXPIRED']) expect(dep(s)).toContain('- 예약금: 환불');
    expect(dep('TRANSFERRED')).toContain('- 예약금: 가승인 취소');
    expect(dep('CAPTURE_DECLINED')).toContain('- 예약금: 매입 거절');

    const noLink = formatReservationTelegramText({
      ...base,
      pax: 2,
      depositStatus: 'NA',
      consoleUrl: 'javascript:alert(1)',
    });
    expect(noLink).not.toContain('<a ');
  });

  it('formats visit date with Korean weekday and 12-hour clock', () => {
    expect(formatKoVisitDateTime('2026-12-07', '12:05')).toBe('2026-12-07 (월) 12:05 PM');
    expect(formatKoVisitDateTime('2026-12-06', '00:00')).toBe('2026-12-06 (일) 12:00 AM');
    expect(formatKoVisitDateTime('2026-12-05', '11:59')).toBe('2026-12-05 (토) 11:59 AM');
    expect(formatKoVisitDateTime('2026-12-08', '23:30:00')).toBe('2026-12-08 (화) 11:30 PM');
  });

  it('derives emailBounceStatus with order-guard and telegramStatus per target', () => {
    const t1 = new Date('2026-12-05T01:00:00Z');
    const t2 = new Date('2026-12-05T02:00:00Z');
    expect(
      deriveEmailBounceStatus('jane@gmial.com', [
        { recipientEmail: 'jane@gmial.com', status: 'BOUNCED', createdAt: t1 },
      ]),
    ).toBe('BOUNCED');
    expect(
      deriveEmailBounceStatus('jane@gmail.com', [
        { recipientEmail: 'jane@gmial.com', status: 'BOUNCED', createdAt: t1 },
        { recipientEmail: 'jane@gmail.com', status: 'SENT', createdAt: t2 },
      ]),
    ).toBe('CORRECTED');

    const tg = deriveTelegramStatus(
      [
        { targetType: 'BRANCH', status: 'FAILED', sentAt: null, createdAt: t1 },
        { targetType: 'HQ', status: 'SENT', sentAt: t1, createdAt: t1 },
      ],
      t1,
      t2,
    );
    expect(tg.status).toBe('PARTIAL_FAILED');
    expect(tg.lastSentAt).toBe(t1.toISOString());

    // No BRANCH/HQ logs: nothing enqueued → SKIPPED; enqueued → PENDING for 1 minute, then FAILED.
    const job = new Date('2026-12-05T01:00:00Z');
    expect(deriveTelegramStatus([], null, t2).status).toBe('SKIPPED');
    expect(deriveTelegramStatus([], job, new Date(job.getTime() + 60_000)).status).toBe('PENDING');
    expect(deriveTelegramStatus([], job, new Date(job.getTime() + 61_000)).status).toBe('FAILED');
    // DevGuard without TELEGRAM_CHAT_ID_TEST logs SKIPPED rows → SKIPPED, not FAILED.
    expect(
      deriveTelegramStatus(
        [
          { targetType: 'BRANCH', status: 'SKIPPED', sentAt: null, createdAt: t1 },
          { targetType: 'HQ', status: 'SKIPPED', sentAt: null, createdAt: t1 },
        ],
        job,
        t2,
      ).status,
    ).toBe('SKIPPED');
  });

  it('DevGuardEmailAdapter checks dryRun only and DevGuardTelegramAdapter prefixes [DEV] cleanly', async () => {
    const fakeEmail = new FakeEmailAdapter();
    const dryGuard = new DevGuardEmailAdapter(fakeEmail, true);
    const dryRes = await dryGuard.sendEmail({ to: 'any@example.com', subject: 'Hello', html: '<p>Hi</p>' });
    expect(dryRes.dryRun).toBe(true);
    expect(fakeEmail.sent).toHaveLength(0);

    const liveGuard = new DevGuardEmailAdapter(fakeEmail, false);
    await liveGuard.sendEmail({ to: 'any@example.com', subject: 'Hello', html: '<p>Hi</p>' });
    expect(fakeEmail.sent[0]?.subject).toBe('[DEV] Hello');

    const fakeTg = new FakeTelegramAdapter();
    const tgGuard = new DevGuardTelegramAdapter(fakeTg, '-100TEST');
    await tgGuard.sendMessage({ chatId: '-100BRANCH', text: '[신규] 왕비집 종로점', parseMode: 'HTML' });
    expect(fakeTg.sent[0]).toEqual({
      chatId: '-100TEST',
      text: '[DEV] [신규] 왕비집 종로점',
      parseMode: 'HTML',
    });
  });
});

describe('mailChangeRows (guest-visible fields only)', () => {
  it('compares date+time, pax, name, phone, request and deposit; never internal memos', async () => {
    const { mailChangeRows } = await import('./service.js');
    const before = {
      reservedDate: '2026-12-20', slotTime: '18:30:00', pax: 9, guestName: 'Alice', guestPhone: '+821012345678',
      notes: null, depositAmount: '150.00', internalNotes: 'a',
    } as unknown as Parameters<typeof mailChangeRows>[0];
    expect(mailChangeRows(before, { ...before, internalNotes: 'b' })).toEqual([]);
    expect(mailChangeRows(before, { ...before, reservedDate: '2026-12-21', pax: 8, depositAmount: '0.00' })).toEqual([
      { label: 'Date & Time', before: 'Dec 20 · 6:30 PM', after: 'Dec 21 · 6:30 PM' },
      { label: 'Guests', before: '9', after: '8' },
      { label: 'Deposit', before: '$150 USD', after: '' },
    ]);
  });
});
