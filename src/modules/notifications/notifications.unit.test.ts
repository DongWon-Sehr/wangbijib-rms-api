import { describe, expect, it } from 'vitest';
import { DevGuardEmailAdapter, FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { DevGuardTelegramAdapter, FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { suggestEmailCorrection } from './email-typo.js';
import { deriveEmailBounceStatus, deriveTelegramStatus } from './status-helper.js';
import { formatReservationTelegramText, renderSystemEmail } from './templates.js';

describe('Stage 3 notification unit logic', () => {
  it('suggests corrections for 15 canonical domains within Damerau-Levenshtein <= 2', () => {
    expect(suggestEmailCorrection('john@gmial.com')).toBe('john@gmail.com');
    expect(suggestEmailCorrection('kim@navre.com')).toBe('kim@naver.com');
    expect(suggestEmailCorrection('user@icoud.com')).toBe('user@icloud.com');
    expect(suggestEmailCorrection('ok@gmail.com')).toBeNull();
    expect(suggestEmailCorrection('corp@custom-company-xyz.org')).toBeNull();
  });

  it('escapes HTML in email templates and blocks non-https URLs', () => {
    const rendered = renderSystemEmail('BOOKING_CONFIRMED', {
      customerName: '<script>alert(1)</script> Jane',
      pax: 4,
      reservationCode: 'WBJ-TEST01',
      reservationDate: '2026-12-25',
      reservationTime: '18:00',
      branchNameEn: 'Myeongdong Central',
      branchNameKo: '왕비집 명동 중앙점',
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
      tag: '[신규]',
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
    expect(text).toContain('🟢 [신규] 종로점 예약알림');
    expect(text).toContain('- 연락처: +1******1234');
    expect(text).toContain('- 관리자메모:\nVIP guest');
    expect(text).toContain('- 예약번호: WBJ-8K3P2M');
    expect(text).not.toContain('+14155551234');
    expect(text).not.toContain('/r/');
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
    await tgGuard.sendMessage({ chatId: '-100BRANCH', text: '[신규] 왕비집 종로점' });
    expect(fakeTg.sent[0]).toEqual({
      chatId: '-100TEST',
      text: '[DEV] [신규] 왕비집 종로점',
    });
  });
});
