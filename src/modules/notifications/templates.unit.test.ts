import { describe, expect, it } from 'vitest';
import { renderSeeded as renderSystemEmail } from '../../test-support/seeded-templates.js';
import {
  brandLogoUrl,
  changedRows,
  setMailAssetOrigin,
  consoleLinkLine,
  consoleUserApprovalLine,
  escapeHtml,
  formatDateEn,
  depositTelegramTitle,
  formatReservationTelegramText,
  formatTime12,
  MAIL_TEMPLATE_PRESETS,
  renderSystemEmail as renderWith,
  renderVariables,
  sanitizeHttpsUrl,
  shortBranchName,
  type SystemEmailTemplateCode,
  type TemplateContext,
} from './templates.js';

// notification-and-template-policy.md 4.1 (자동 메일 코드 목록, 다국어 폴백) and 5 (치환 변수 HTML 이스케이프).
const ALL_CODES: SystemEmailTemplateCode[] = [
  'BOOKING_CONFIRMED',
  'BOOKING_MODIFIED',
  'BOOKING_CANCELLED',
  'BOOKING_TRANSFERRED',
  'VISIT_REMINDER',
  'MANAGE_LINK_RESEND',
  'DEPOSIT_VOIDED',
  'DEPOSIT_CAPTURED',
  'DEPOSIT_REFUNDED',
  'PAYMENT_EXPIRED_VOIDED',
];

const XSS = `<script>alert("x")</script><a href='https://phish'>`;

const base: TemplateContext = {
  customerName: 'Alice Kim',
  pax: 4,
  reservationCode: 'WBJ-ABC234',
  reservationDate: '2026-12-26',
  reservationTime: '6:30 PM',
  branchNameEn: 'Myeongdong Central',
  branchAddress: 'Seoul',
  branchGoogleLink: 'https://maps.google.com/?q=1',
  manageUrl: 'https://booking.wangbijib-restaurant.com/r/tok.1.sig',
  depositAmountUsd: 150,
  penaltyRate: 50,
  penaltyAmountUsd: 75,
  releaseAmountUsd: 75,
  notes: 'Window seat\nplease',
};

const hostile: TemplateContext = {
  ...base,
  customerName: XSS,
  notes: XSS,
  branchNameEn: XSS,
  branchAddress: XSS,
  reservationDate: XSS,
  reservationTime: XSS,
  customNote: XSS,
  manageUrl: 'javascript:alert(1)',
  branchGoogleLink: 'javascript:alert(2)',
};

describe('system email templates (notification-and-template-policy.md 4.1)', () => {
  it.each(ALL_CODES)('%s renders the branded English email with code-specific content', (code) => {
    const { subject, html } = renderSystemEmail(code, base);
    expect(subject.startsWith('[Wangbijib] ')).toBe(true);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<html>'); // policy 4.1: no language concept, single English copy
    expect(html).toContain('All reservation times are in Korea time.');
    expect(html).not.toContain('KST'); // owner: no KST in guest mail
    // No reservation code where no reservation exists (expired checkout).
    if (code !== 'PAYMENT_EXPIRED_VOIDED') expect(subject).toContain(base.reservationCode);
    expect(html).toContain('Dear Alice Kim');
    expect(html).not.toMatch(/\[\[[a-z_]+\]\]/); // no unreplaced variables
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('NaN');
  });

  it.each(ALL_CODES)('%s HTML-escapes every user/branch-supplied value and drops non-https links', (code) => {
    const { html } = renderSystemEmail(code, hostile);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain("<a href='https://phish'>");
    expect(html).not.toContain('javascript:');
    expect(html).toContain('Dear &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  it('header shows the API-hosted logo when logoUrl is set, text-only otherwise', () => {
    setMailAssetOrigin('https://api.example.com/api/v1/');
    const logoUrl = brandLogoUrl();
    expect(logoUrl).toBe('https://api.example.com/api/v1/assets/brand/wangbijib-logo.png');
    expect(renderSystemEmail('BOOKING_CONFIRMED', { ...base, logoUrl }).html).toContain(`<img src="${logoUrl}"`);
    expect(renderSystemEmail('BOOKING_CONFIRMED', base).html).not.toContain('<img');
  });

  it('deposit-bearing templates show the right amounts (payment-and-deposit-policy.md 4 notifications)', () => {
    expect(renderSystemEmail('DEPOSIT_VOIDED', base).html).toContain('($75 USD) has been fully released. You have not been charged.');
    const { releaseAmountUsd: _r, ...noRelease } = base;
    expect(renderSystemEmail('DEPOSIT_VOIDED', noRelease).html).toContain('$150 USD');
    expect(renderSystemEmail('DEPOSIT_CAPTURED', base).html).toContain('a cancellation fee of $75 USD (50% of your $150 USD deposit) has been charged to your card');
    expect(renderSystemEmail('DEPOSIT_CAPTURED', base).html).toContain('The remaining $75 USD hold has been released and will not be charged.');
    expect(renderSystemEmail('DEPOSIT_CAPTURED', { ...base, penaltyRate: 100, penaltyAmountUsd: 150 }).html).not.toContain('remaining');
    expect(renderSystemEmail('DEPOSIT_REFUNDED', base).html).toContain('a refund of $75 USD');
    expect(renderSystemEmail('PAYMENT_EXPIRED_VOIDED', base).html).toContain('the temporary hold of $150 USD has been released');
    // The cancel mail is sent before the provider call, so it never states a deposit result (2026.12.08 decision).
    for (const ctx of [base, { ...base, penaltyRate: 0, penaltyAmountUsd: 0, releaseAmountUsd: 150 }, { ...base, depositStatus: 'NA' }, { ...base, depositStatus: 'CARD_SAVED' }]) {
      const cancelled = renderSystemEmail('BOOKING_CANCELLED', ctx).html;
      expect(cancelled).not.toMatch(/released|charged|Cancellation fee|Reason:/);
    }
    // Guest/staff reasons stay internal; only the automatic cancel for a failed saved-card hold names its reason.
    expect(renderSystemEmail('BOOKING_CANCELLED', { ...base, cancelReason: 'Trip cancelled' }).html).not.toContain('Reason:');
    expect(renderSystemEmail('BOOKING_CANCELLED', { ...base, cancelReason: 'DEPOSIT_AUTH_FAILED' }).html).toContain(
      '<strong>Reason:</strong> This reservation was cancelled automatically because the deposit hold could not be placed',
    );
    expect(renderSystemEmail('BOOKING_CONFIRMED', base).html).toContain('>Deposit<');
    expect(renderSystemEmail('BOOKING_CONFIRMED', { ...base, depositAmountUsd: 0 }).html).not.toContain('>Deposit<');
  });

  it('manage link button only for https/localhost URLs; notes keep line breaks after escaping', () => {
    const html = renderSystemEmail('BOOKING_CONFIRMED', base).html;
    expect(html).toContain(`href="${base.manageUrl}"`);
    expect(html).toContain('Window seat<br>please');
    expect(renderSystemEmail('BOOKING_CONFIRMED', { ...base, manageUrl: 'http://evil.example.com' }).html).not.toContain('Manage / Modify');
  });

  it('MANAGE_LINK_RESEND shows the one reservation with its manage button', () => {
    const html = renderSystemEmail('MANAGE_LINK_RESEND', base).html;
    expect(html).toContain(base.reservationCode);
    expect(html).toContain(`href="${base.manageUrl}"`);
    expect(html).toContain('Manage / Modify Reservation');
  });

});

describe('manual template variables (policy 5 치환 변수)', () => {
  it('escapes user input in HTML mode, leaves plain-text mode raw, and blanks unknown variables', () => {
    const tpl = '[[customer_name]] / [[NOTES]] / [[custom_note]] / [[branch_google_link]] / [[unknown_var]] / [[deposit_amount]]';
    expect(renderVariables(tpl, hostile, true)).toBe(
      `${escapeHtml(XSS)} / ${escapeHtml(XSS)} / ${escapeHtml(XSS)} /  /  / $150 USD`,
    );
    expect(renderVariables('[[customer_name]]', hostile, false)).toBe(XSS);
  });

  it('system mail shows the English branch name only; staff-template [[branch_name_ko]] stays Korean as written', () => {
    expect(renderSystemEmail('BOOKING_CONFIRMED', base).html).toContain('>Myeongdong Central</td>');
    expect(renderVariables('[[branch_name_en]] / [[branch_name_ko]]', { ...base, branchNameKo: '왕비집 명동중앙점' }, true)).toBe('Myeongdong Central / 왕비집 명동중앙점');
  });

  it('escapeHtml covers & < > " \' and sanitizeHttpsUrl only allows https (and localhost for dev)', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    expect(sanitizeHttpsUrl('https://a.b/c d?x="1"')).toBe('https://a.b/c%20d?x=%221%22');
    expect(sanitizeHttpsUrl('http://localhost:5174/r/x')).toBe('http://localhost:5174/r/x');
    for (const bad of ['http://a.b', 'javascript:alert(1)', 'data:text/html,x', '', null, undefined]) expect(sanitizeHttpsUrl(bad)).toBe('');
  });
});

describe('Telegram reservation text (policy 3 예약 텔레그램 메시지 포맷: parse_mode=HTML)', () => {
  it('escapes hostile guest input', () => {
    const text = formatReservationTelegramText({
      title: '신규 예약',
      branchNameKo: '왕비집 <b>종로</b>',
      reservationCode: 'WBJ-ABC234',
      reservedDate: '2026-12-26',
      slotTime: '18:30',
      guestName: XSS,
      pax: 2,
      guestPhone: '+821012345678',
      notes: XSS,
      internalNotes: XSS,
      depositStatus: 'NA',
      consoleUrl: 'javascript:alert(1)',
    });
    expect(text).not.toContain('<script>');
    expect(text).not.toContain('<b>종로</b>');
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('예약금'); // NA → line omitted
  });
});

describe('shortBranchName (reservation Telegram title branch label)', () => {
  it.each([
    ['왕비집 명동본점', '본점'],
    ['왕비집 명동중앙점', '중앙점'],
    ['왕비집 명동2호점', '2호점'],
    ['왕비집 육호점', '육호점'],
    ['왕비집 종로점', '종로점'],
    ['왕비집 시청무교점', '시청무교점'],
    ['한식왕비집 중앙점', '한식 중앙점'],
    ['한식왕비집 을지로점', '한식 을지로점'],
    ['한식왕비집 명동점', '한식 명동점'],
    ['왕비집', '왕비집'],
    ['Test Branch', 'Test Branch'],
  ])('%s → %s', (name, short) => {
    expect(shortBranchName(name)).toBe(short);
  });
});

describe('depositTelegramTitle (deposit result Telegram title)', () => {
  it('names why the deposit ended', () => {
    const t = (n: Parameters<typeof depositTelegramTitle>[0], status: string, rate?: number) =>
      depositTelegramTitle(n, status, '2026-12-15', '2026-12-17', rate);
    expect(t('DEPOSIT_VOIDED', 'CONFIRMED')).toBe('방문완료 / 예약금 100% 환불');
    expect(depositTelegramTitle('DEPOSIT_VOIDED', 'CONFIRMED', '2026-12-20', '2026-12-17')).toBe('예약금 100% 환불');
    expect(t('DEPOSIT_VOIDED', 'CANCELLED')).toBe('예약 취소 / 예약금 100% 환불');
    expect(t('DEPOSIT_CAPTURED', 'NO_SHOW', 100)).toBe('노쇼 / 가승인 100% 매입');
    expect(t('DEPOSIT_CAPTURED', 'CANCELLED', 50)).toBe('예약 취소 / 예약금 50% 매입');
    expect(t('DEPOSIT_CAPTURED', 'CANCELLED', 100)).toBe('예약 취소 / 예약금 100% 매입');
    expect(t('DEPOSIT_REFUNDED', 'CANCELLED')).toBe('예약금 환불');
  });

  it('picks the emoji from the event before " / "', () => {
    const head = (title: Parameters<typeof formatReservationTelegramText>[0]['title']) =>
      formatReservationTelegramText({
        title,
        branchNameKo: '왕비집 종로점',
        reservationCode: 'WBJ-ABC234',
        reservedDate: '2026-12-15',
        slotTime: '20:40',
        pax: 13,
        guestName: 'A',
        guestPhone: '+821012345678',
        depositStatus: 'VOIDED',
      }).split('\n')[0];
    expect(head('방문완료 / 예약금 100% 환불')).toBe('✅ [종로점] 방문완료 / 예약금 100% 환불');
    expect(head('예약 취소 / 예약금 50% 매입')).toBe('🔴 [종로점] 예약 취소 / 예약금 50% 매입');
    expect(head('노쇼 / 가승인 100% 매입')).toBe('⚫ [종로점] 노쇼 / 가승인 100% 매입');
    expect(head('예약금 가승인 실패')).toBe('⚠️ [종로점] 예약금 가승인 실패');
    expect(head('예약금 환불')).toBe('💳 [종로점] 예약금 환불');
  });
});

describe('promotion the guest booked with (reservations.promo_text)', () => {
  const ctx = {
    customerName: 'A',
    pax: 2,
    reservationCode: 'WBJ-ABC234',
    reservationDate: 'Dec 26',
    reservationTime: '6:00 PM',
    branchNameEn: 'Jongno',
    branchAddress: '',
  };
  const preset = MAIL_TEMPLATE_PRESETS.reservation_details.html;
  it('shows the Promotion row only when the reservation has one', () => {
    const withPromo = renderWith('BOOKING_CONFIRMED', { ...ctx, promo: 'Free <Cheese>' }, { subject: 'x', bodyHtml: preset });
    expect(withPromo.html).toContain('Promotion');
    expect(withPromo.html).toContain('Free &lt;Cheese&gt;');
    const without = renderWith('BOOKING_CONFIRMED', ctx, { subject: 'x', bodyHtml: preset });
    expect(without.html).not.toContain('Promotion');
  });
  it('adds a 프로모션 line to the Telegram message when set', () => {
    const base = { title: '신규 예약' as const, branchNameKo: '왕비집 종로점', reservationCode: 'WBJ-ABC234', reservedDate: '2026-12-26', slotTime: '18:00', pax: 2, guestName: 'A', guestPhone: '+821012345678', depositStatus: 'NA' };
    expect(formatReservationTelegramText({ ...base, promoText: 'Free Cheese' })).toContain('- 프로모션: Free Cheese');
    expect(formatReservationTelegramText(base)).not.toContain('프로모션');
  });
});

describe('consoleLinkLine (Telegram console deep link)', () => {
  it('links https, prints copyable text for local http (Telegram will not link localhost), drops other schemes', () => {
    expect(consoleLinkLine('https://console.example.com/reservations/r1')).toBe(
      '<a href="https://console.example.com/reservations/r1">예약 상세보기</a>',
    );
    expect(consoleLinkLine('http://localhost:5173/reservations/r1')).toBe('예약 상세보기: http://localhost:5173/reservations/r1');
    expect(consoleLinkLine('javascript:alert(1)')).toBe('');
  });
});

describe('consoleUserApprovalLine (admin signup pending alerts)', () => {
  it('links the console users tab for an https origin (trailing slash tolerated)', () => {
    expect(consoleUserApprovalLine('https://console.example.com/')).toBe(
      '<a href="https://console.example.com/settings?tab=users&amp;status=PENDING">승인 페이지 열기</a>',
    );
  });

  it('falls back to plain text for http/local, non-URL or missing origins', () => {
    for (const origin of ['http://localhost:5173', 'http://console.example.com', 'javascript:alert(1)', undefined]) {
      const line = consoleUserApprovalLine(origin);
      expect(line).toBe('콘솔 설정 &gt; 사용자에서 승인·거절해 주세요.');
      expect(line).not.toContain('<a');
    }
  });

  it('escapes quotes in the origin so the href attribute cannot break out', () => {
    expect(consoleUserApprovalLine('https://c.example.com/"><b>x')).not.toContain('"><b>');
  });
});

describe('formatDateEn (mail [[reservation_date]], legacy "Dec 3")', () => {
  it('drops the year and leading zero', () => {
    expect(['2026-12-03', '2027-01-15'].map(formatDateEn)).toEqual(['Dec 3', 'Jan 15']);
  });
});

describe('formatTime12 (mail [[reservation_time]]; storage stays 24-hour)', () => {
  it('maps midnight, noon and evening slots', () => {
    expect(['00:30', '11:50', '12:00', '18:30'].map(formatTime12)).toEqual(['12:30 AM', '11:50 AM', '12:00 PM', '6:30 PM']);
  });
});

describe('editable automatic mails (mail_templates system rows)', () => {
  it('renders the stored row, still escaping values; block tokens render only in the body', () => {
    const out = renderWith('VISIT_REMINDER', base, {
      subject: 'See you [[customer_name]] [[reservation_details]]',
      bodyHtml: '<p>Hi [[customer_name]]</p>[[reservation_details]][[manage_button]][[deposit_notice]]',
    });
    expect(out.subject).toBe(`See you ${base.customerName} `);
    expect(out.html).toContain('Manage / Modify Reservation');
    expect(out.html).toContain(escapeHtml(base.reservationCode));
    expect(out.html).not.toContain('[[');
  });

  it('VISIT_REMINDER default reads as a day-before reminder with details and manage button', () => {
    const out = renderSystemEmail('VISIT_REMINDER', base);
    expect(out.subject).toContain('Reservation Reminder');
    expect(out.html).toContain('tomorrow');
    expect(out.html).toContain('Manage / Modify Reservation');
  });
});

describe('preset blocks and data-if rows', () => {
  const details = MAIL_TEMPLATE_PRESETS.reservation_details.html;
  it('drops data-if rows whose value is empty ($0 deposit, no notes, non-https map link) and keeps filled ones', () => {
    const empty = renderVariables(details, { ...base, depositAmountUsd: 0, notes: null, branchGoogleLink: 'http://x' }, true);
    expect(empty).not.toContain('Deposit');
    expect(empty).not.toContain('Special Request');
    expect(empty).not.toContain('Google Maps');
    expect(empty).toContain('Reservation Code');
    const full = renderVariables(details, { ...base, depositAmountUsd: 100, notes: 'Window', branchGoogleLink: 'https://maps.example' }, true);
    expect(full).toContain('$100 USD');
    expect(full).toContain('Window');
    expect(full).toContain('href="https://maps.example"');
    expect(full).not.toContain('[[');
  });

  it('data-if="a,b" drops the row only when every listed value is empty', () => {
    const row = '<table><tr data-if="notes,custom_note"><td>[[notes]] [[custom_note]]</td></tr></table>';
    expect(renderVariables(row, { ...base, notes: null, customNote: null }, true)).toBe('<table></table>');
    expect(renderVariables(row, { ...base, notes: null, customNote: 'Hi' }, true)).toContain('Hi');
  });

  it('defaults embed the editable presets, so the manage button text is plain HTML', () => {
    const out = renderSystemEmail('BOOKING_CONFIRMED', base);
    expect(out.html).toContain('Manage / Modify Reservation');
    expect(out.html).toContain(escapeHtml(base.reservationCode));
  });
});

describe('PAYMENT_EXPIRED_VOIDED must not read like a confirmation', () => {
  it('leads with the not-made warning, has no details table or manage button, offers Book Again', () => {
    const { subject, html } = renderSystemEmail('PAYMENT_EXPIRED_VOIDED', { ...base, bookingUrl: 'https://booking.example.com' });
    expect(subject).toContain('NOT Confirmed');
    expect(html).toContain('Your reservation was NOT made');
    expect(html).not.toContain('Reservation Code');
    expect(html).not.toContain('Manage / Modify Reservation');
    expect(html).toContain('href="https://booking.example.com"');
  });
});

describe('change diff (예약 변경 Telegram strike-through, mail [[change_summary]])', () => {
  const tg = {
    title: '예약 변경' as const,
    branchNameKo: '왕비집 종로점',
    reservationCode: 'WBJ-ABC234',
    reservedDate: '2026-12-21',
    slotTime: '18:30',
    pax: 6,
    guestName: 'Alice Kim',
    guestPhone: '+821012345678',
    depositStatus: 'NA',
  };
  const prev = { ...tg, reservedDate: '2026-12-20', pax: 4 };

  it('marks only changed lines and lists them under the header', () => {
    const text = formatReservationTelegramText({ ...tg, previous: prev });
    expect(text.split('\n').slice(0, 2)).toEqual(['🟡 [종로점] 예약 변경', '- 변경 항목: 방문일, 인원']);
    expect(text).toContain('- 방문일: <s>2026-12-20 (일) 6:30 PM</s> → 2026-12-21 (월) 6:30 PM');
    expect(text).toContain('- 인원: <s>4명</s> → 6명');
    expect(text).toContain('- 이름: Alice Kim');
    expect(text).not.toContain('예약금');
  });

  it('unchanged or no previous: same text as before, no 변경 항목 line', () => {
    const same = formatReservationTelegramText({ ...tg, previous: tg });
    expect(same).toBe(formatReservationTelegramText(tg));
    expect(same).not.toContain('변경 항목');
    expect(same).not.toContain('<s>');
  });

  it('escapes user text inside the strike-through and shows added/removed memos and deposits', () => {
    const text = formatReservationTelegramText({
      ...tg,
      guestName: XSS,
      notes: 'new <b>',
      depositStatus: 'AUTHORIZED',
      depositAmountUsd: 100,
      previous: { ...tg, guestName: '<i>old</i>', notes: null },
    });
    expect(text).not.toContain('<script>');
    expect(text).toContain('- 이름: <s>&lt;i&gt;old&lt;/i&gt;</s> → &lt;script&gt;');
    expect(text).toContain('- 고객메모:\n<s>(없음)</s>\n→ new &lt;b&gt;');
    expect(text).toContain('- 예약금: <s>(없음)</s> → 가승인 $100.00');
    expect(text).toContain('- 변경 항목: 이름, 예약금, 고객메모');
  });

  it('mail [[change_summary]]: escaped table, old value struck through, empty when nothing changed', () => {
    const changes = changedRows([
      { label: 'Date & Time', before: 'Dec 20 · 6:30 PM', after: 'Dec 21 · 6:30 PM' },
      { label: 'Guests', before: '4', after: '6' },
      { label: 'Name', before: 'Alice', after: 'Alice' },
      { label: 'Special Request', before: '', after: XSS },
    ]);
    expect(changes.map((c) => c.label)).toEqual(['Date & Time', 'Guests', 'Special Request']);
    const html = renderSystemEmail('BOOKING_MODIFIED', { ...base, changes }).html;
    expect(html).toContain('What changed');
    expect(html).toContain('Date &amp; Time</td>');
    expect(html).toMatch(/<s style="[^"]*line-through[^"]*">Dec 20 · 6:30 PM<\/s> → <strong>Dec 21 · 6:30 PM<\/strong>/);
    expect(html).toContain('>—</s> → <strong>&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('>Name<');
    // Summary sits above the details table in the shipped template.
    expect(html.indexOf('What changed')).toBeLessThan(html.indexOf('Reservation Code'));
    // The details card has its own header, once, between the change table and the details rows.
    expect(html.split('Updated reservation')).toHaveLength(2);
    expect(html.indexOf('What changed')).toBeLessThan(html.indexOf('Updated reservation'));
    expect(html.indexOf('Updated reservation')).toBeLessThan(html.indexOf('Reservation Code'));
    const unchanged = renderSystemEmail('BOOKING_MODIFIED', base).html;
    expect(unchanged).not.toContain('What changed');
    expect(unchanged).toContain('Updated reservation');
    expect(renderVariables('[[change_summary]]', { ...base, changes }, false)).toBe('');
  });
});
