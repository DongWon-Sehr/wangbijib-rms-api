import { PAYMENT_TTL_MINUTES } from '../../config/constants.js';
import { maskPhone } from '../auth/pii-masking.js';
import { getKstDayOfWeek } from '../slots/policy.js';

export type SystemEmailTemplateCode =
  | 'BOOKING_CONFIRMED'
  | 'BOOKING_MODIFIED'
  | 'BOOKING_CANCELLED'
  | 'BOOKING_TRANSFERRED'
  | 'MANAGE_LINK_RESEND'
  | 'DEPOSIT_VOIDED'
  | 'DEPOSIT_CAPTURED'
  | 'DEPOSIT_REFUNDED'
  | 'PAYMENT_EXPIRED_VOIDED';

export interface TemplateContext {
  /** reservations.locale; automatic mail renders `ko`, everything else falls back to `en`. */
  locale?: string | null;
  customerName: string;
  pax: number;
  reservationCode: string;
  reservationDate: string;
  reservationTime: string;
  branchNameEn: string;
  branchNameKo: string;
  branchAddress: string;
  branchGoogleLink?: string | null;
  depositAmountUsd?: number;
  depositStatus?: string;
  penaltyRate?: number;
  penaltyAmountUsd?: number;
  releaseAmountUsd?: number;
  manageUrl?: string;
  /** Absolute https URL of the header logo (booking origin); omitted → text-only header. */
  logoUrl?: string;
  notes?: string | null;
  altBranchNameEn?: string | null;
  altBranchAddress?: string | null;
  altBranchGoogleLink?: string | null;
  customNote?: string | null;
  extraReservations?: Array<{
    reservationCode: string;
    branchNameEn: string;
    reservationDate: string;
    reservationTime: string;
    pax: number;
    manageUrl: string;
  }>;
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeHttpsUrl(url: string | null | undefined): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://localhost')) {
    return '';
  }
  return escapeHtml(encodeURI(trimmed));
}

/** Telegram HTML line linking the console users tab (approve/reject). https only: local/http origins get plain text (">" pre-escaped). */
export function consoleUserApprovalLine(consoleOrigin: string | undefined): string {
  const href = consoleOrigin?.startsWith('https://')
    ? sanitizeHttpsUrl(`${consoleOrigin.replace(/\/$/, '')}/settings?tab=users&status=PENDING`)
    : '';
  return href ? `<a href="${href}">승인 페이지 열기</a>` : '콘솔 설정 &gt; 사용자에서 승인·거절해 주세요.';
}

function formatUsd(amount?: number): string {
  return `$${Number(amount ?? 0).toFixed(0)} USD`;
}

export function renderVariables(template: string, ctx: TemplateContext, isHtml: boolean): string {
  const esc = (v: string) => (isHtml ? escapeHtml(v) : v);
  const notesRendered = ctx.notes
    ? isHtml
      ? escapeHtml(ctx.notes).replaceAll('\n', '<br>')
      : ctx.notes
    : '';
  const map: Record<string, string> = {
    customer_name: esc(ctx.customerName),
    pax: String(ctx.pax),
    reservation_code: esc(ctx.reservationCode),
    reservation_date: esc(ctx.reservationDate),
    reservation_time: esc(ctx.reservationTime),
    branch_name_en: esc(ctx.branchNameEn),
    branch_name_ko: esc(ctx.branchNameKo),
    branch_address: esc(ctx.branchAddress),
    branch_google_link: isHtml
      ? sanitizeHttpsUrl(ctx.branchGoogleLink)
      : (ctx.branchGoogleLink ?? ''),
    deposit_amount: formatUsd(ctx.depositAmountUsd),
    deposit_status: esc(ctx.depositStatus ?? 'NA'),
    penalty_rate: `${ctx.penaltyRate ?? 0}%`,
    penalty_amount: formatUsd(ctx.penaltyAmountUsd),
    release_amount: formatUsd(ctx.releaseAmountUsd),
    manage_url: isHtml ? sanitizeHttpsUrl(ctx.manageUrl) : (ctx.manageUrl ?? ''),
    notes: notesRendered,
    alt_branch_name_en: esc(ctx.altBranchNameEn ?? ''),
    alt_branch_address: esc(ctx.altBranchAddress ?? ''),
    alt_branch_google_link: isHtml
      ? sanitizeHttpsUrl(ctx.altBranchGoogleLink)
      : (ctx.altBranchGoogleLink ?? ''),
    custom_note: ctx.customNote
      ? isHtml
        ? escapeHtml(ctx.customNote).replaceAll('\n', '<br>')
        : ctx.customNote
      : '',
  };

  return template.replace(/\[\[([a-z0-9_]+)\]\]/gi, (_, key: string) => map[key.toLowerCase()] ?? '');
}

// notification-and-template-policy.md 4.1: automatic mail locales en (default) + ko; anything else falls back to en.
type MailLocale = 'en' | 'ko';
const mailLocale = (locale?: string | null): MailLocale => (locale === 'ko' ? 'ko' : 'en');

const LABELS = {
  en: {
    code: 'Reservation Code',
    branch: 'Branch',
    when: 'Date & Time (KST)',
    guests: 'Guests',
    address: 'Address',
    deposit: 'Deposit',
    notes: 'Special Request',
    manage: 'Manage / Modify Reservation',
    openManage: 'Open Manage Page',
    tagline: 'Premium Korean BBQ Reservation',
    footer: 'All reservation times are in Korea Standard Time (KST, UTC+9). Reply to wangbijib@gmail.com for assistance.',
  },
  ko: {
    code: '예약번호',
    branch: '지점',
    when: '방문 일시 (KST)',
    guests: '인원',
    address: '주소',
    deposit: '보증금 가승인',
    notes: '요청사항',
    manage: '예약 확인 / 변경하기',
    openManage: '예약 관리 페이지 열기',
    tagline: '프리미엄 한식 BBQ 예약',
    footer: '모든 예약 시간은 한국 표준시(KST, UTC+9) 기준입니다. 문의는 wangbijib@gmail.com 으로 회신해 주세요.',
  },
} as const;

// Logo is hosted by the booking app (public/brand); email clients fetch it remotely, alt text covers blocked images.
export function brandLogoUrl(bookingOrigin: string): string {
  return `${bookingOrigin.replace(/\/$/, '')}/brand/wangbijib-logo.png`;
}

export function wrapBrandEmailHtml(title: string, bodyInnerHtml: string, locale?: string | null, logoUrl?: string): string {
  const lang = mailLocale(locale);
  const L = LABELS[lang];
  const logo = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" width="126" height="48" alt="WANGBIJIB · 왕비집" style="display:block;margin:0 auto 8px;border:0;outline:none;text-decoration:none;height:48px;width:126px;" />`
    : '';
  return `<!DOCTYPE html>
<html lang="${lang}">
<head><meta charset="utf-8" /><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f8f7f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c1917;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e7e2da;border-radius:14px;overflow:hidden;">
          <tr>
            <td align="center" style="background:#ffffff;padding:20px 24px 16px;border-bottom:3px solid #8b2635;text-align:center;">
              ${logo}<div style="font-size:16px;font-weight:700;letter-spacing:0.3px;color:#8b2635;">WANGBIJIB · 왕비집</div>
              <div style="font-size:12px;color:#78716c;margin-top:2px;">${L.tagline}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;font-size:14px;line-height:1.6;color:#292524;">
              ${bodyInnerHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 24px;background:#faf8f5;border-top:1px solid #e7e2da;font-size:11px;color:#78716c;">
              ${L.footer}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function reservationDetailsTable(ctx: TemplateContext, lang: MailLocale): string {
  const L = LABELS[lang];
  const mapLink = sanitizeHttpsUrl(ctx.branchGoogleLink);
  const branch =
    lang === 'ko' && ctx.branchNameKo
      ? escapeHtml(ctx.branchNameKo)
      : `${escapeHtml(ctx.branchNameEn)} (${escapeHtml(ctx.branchNameKo)})`;
  const rows: Array<[string, string]> = [
    [L.code, `<strong>${escapeHtml(ctx.reservationCode)}</strong>`],
    [L.branch, branch],
    [L.when, `${escapeHtml(ctx.reservationDate)} · ${escapeHtml(ctx.reservationTime)}`],
    [L.guests, `${ctx.pax}`],
  ];
  if (ctx.branchAddress) {
    rows.push([
      L.address,
      mapLink
        ? `${escapeHtml(ctx.branchAddress)} (<a href="${mapLink}" style="color:#8b2635;">Google Maps</a>)`
        : escapeHtml(ctx.branchAddress),
    ]);
  }
  if ((ctx.depositAmountUsd ?? 0) > 0) {
    rows.push([L.deposit, formatUsd(ctx.depositAmountUsd)]);
  }
  if (ctx.notes) {
    rows.push([L.notes, escapeHtml(ctx.notes).replaceAll('\n', '<br>')]);
  }
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;border:1px solid #e7e2da;border-radius:10px;border-collapse:separate;">
    ${rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">${k}</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">${v}</td></tr>`,
      )
      .join('')}
  </table>`;
}

function manageButton(url: string | undefined, lang: MailLocale): string {
  const safe = sanitizeHttpsUrl(url);
  if (!safe) return '';
  return `<p style="margin:20px 0;"><a href="${safe}" style="display:inline-block;background:#8b2635;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px;font-size:13px;">${LABELS[lang].manage}</a></p>`;
}

interface MailCopy {
  subject: string;
  heading: string;
  intro: string; // HTML, user values already escaped
  extra?: string; // HTML placed after the details table
  details?: boolean; // default true
  manage?: boolean; // default false
}

function resendList(ctx: TemplateContext, lang: MailLocale): string {
  const open = LABELS[lang].openManage;
  const guests = (n: number) => (lang === 'ko' ? `${n}명` : `${n} guests`);
  return ctx.extraReservations?.length
    ? ctx.extraReservations
        .map(
          (r) =>
            `<li style="margin-bottom:10px;"><strong>${escapeHtml(r.reservationCode)}</strong> · ${escapeHtml(r.branchNameEn)} · ${escapeHtml(r.reservationDate)} ${escapeHtml(r.reservationTime)} (${guests(r.pax)})<br><a href="${sanitizeHttpsUrl(r.manageUrl)}" style="color:#8b2635;">${open}</a></li>`,
        )
        .join('')
    : `<li>${escapeHtml(ctx.reservationCode)} — <a href="${sanitizeHttpsUrl(ctx.manageUrl)}" style="color:#8b2635;">${open}</a></li>`;
}

function copyEn(code: SystemEmailTemplateCode, ctx: TemplateContext): MailCopy {
  const name = escapeHtml(ctx.customerName);
  const rc = escapeHtml(ctx.reservationCode);
  switch (code) {
    case 'BOOKING_CONFIRMED':
      return { subject: `[Wangbijib] Reservation Confirmed (${ctx.reservationCode})`, heading: 'Reservation Confirmed', intro: `Dear ${name}, your reservation at Wangbijib has been confirmed.`, manage: true };
    case 'BOOKING_MODIFIED':
      return { subject: `[Wangbijib] Reservation Updated (${ctx.reservationCode})`, heading: 'Reservation Updated', intro: `Dear ${name}, your reservation details have been updated.`, manage: true };
    case 'BOOKING_TRANSFERRED':
      return { subject: `[Wangbijib] Reservation Moved to ${ctx.branchNameEn} (${ctx.reservationCode})`, heading: 'Reservation Branch Updated', intro: `Dear ${name}, your reservation has been moved to <strong>${escapeHtml(ctx.branchNameEn)}</strong>. Please note your new reservation code and link below.`, manage: true };
    case 'BOOKING_CANCELLED':
      return {
        subject: `[Wangbijib] Reservation Cancelled (${ctx.reservationCode})`,
        heading: 'Reservation Cancelled',
        intro: `Dear ${name}, your reservation (${rc}) has been cancelled.`,
        extra:
          (ctx.depositAmountUsd ?? 0) > 0
            ? `<strong>Deposit:</strong> ${
                (ctx.penaltyAmountUsd ?? 0) > 0
                  ? `Cancellation fee ${ctx.penaltyRate ?? 0}% (${formatUsd(ctx.penaltyAmountUsd)}) charged to your card.${(ctx.releaseAmountUsd ?? 0) > 0 ? ` The remaining ${formatUsd(ctx.releaseAmountUsd)} hold has been released and will not be charged.` : ''}`
                  : `The temporary hold on your card (${formatUsd(ctx.releaseAmountUsd)}) has been released. You have not been charged.`
              } Your card statement may take 3–7 business days to update.`
            : '',
      };
    case 'MANAGE_LINK_RESEND':
      return { subject: `[Wangbijib] Your Upcoming Reservation Link(s)`, heading: 'Manage Your Reservation', intro: 'Here are your active upcoming reservations at Wangbijib:', details: false };
    case 'DEPOSIT_VOIDED':
      return { subject: `[Wangbijib] Deposit Hold Released (${ctx.reservationCode})`, heading: 'Deposit Hold Released', intro: `Dear ${name}, the temporary hold on your card (${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)}) has been fully released. You have not been charged. Your card statement may take 3–7 business days to update.` };
    case 'DEPOSIT_CAPTURED': {
      // Context has no capture reason (cancel vs no-show), so the fee name stays neutral.
      const rate = ctx.penaltyRate ?? 100;
      const remaining = (ctx.depositAmountUsd ?? 0) - (ctx.penaltyAmountUsd ?? 0);
      const released = rate < 100 && remaining > 0 ? ` The remaining ${formatUsd(remaining)} hold has been released and will not be charged.` : '';
      return { subject: `[Wangbijib] Cancellation Fee Charged (${ctx.reservationCode})`, heading: 'Cancellation Fee Charged', intro: `Dear ${name}, a cancellation fee of ${formatUsd(ctx.penaltyAmountUsd)} (${rate}% of your ${formatUsd(ctx.depositAmountUsd)} deposit) has been charged to your card for reservation ${rc}.${released}` };
    }
    case 'DEPOSIT_REFUNDED':
      return { subject: `[Wangbijib] Deposit Refunded (${ctx.reservationCode})`, heading: 'Deposit Refunded', intro: `Dear ${name}, a refund of ${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)} has been processed for reservation ${rc}.` };
    case 'PAYMENT_EXPIRED_VOIDED':
      return { subject: `[Wangbijib] Card Hold Released (${ctx.reservationCode})`, heading: 'Card Hold Released', intro: `Dear ${name}, because the ${PAYMENT_TTL_MINUTES}-minute checkout window expired before your reservation was confirmed, the temporary hold on your card (${formatUsd(ctx.depositAmountUsd)}) was automatically released. You have not been charged.` };
  }
}

function copyKo(code: SystemEmailTemplateCode, ctx: TemplateContext): MailCopy {
  const name = escapeHtml(ctx.customerName);
  const rc = escapeHtml(ctx.reservationCode);
  const branchKo = escapeHtml(ctx.branchNameKo || ctx.branchNameEn);
  switch (code) {
    case 'BOOKING_CONFIRMED':
      return { subject: `[왕비집] 예약이 확정되었습니다 (${ctx.reservationCode})`, heading: '예약 확정', intro: `${name}님, 왕비집 예약이 확정되었습니다.`, manage: true };
    case 'BOOKING_MODIFIED':
      return { subject: `[왕비집] 예약이 변경되었습니다 (${ctx.reservationCode})`, heading: '예약 변경', intro: `${name}님, 예약 내용이 변경되었습니다.`, manage: true };
    case 'BOOKING_TRANSFERRED':
      return { subject: `[왕비집] 예약 지점이 ${ctx.branchNameKo || ctx.branchNameEn}(으)로 변경되었습니다 (${ctx.reservationCode})`, heading: '예약 지점 변경', intro: `${name}님, 예약이 <strong>${branchKo}</strong>(으)로 이동되었습니다. 아래 새 예약번호와 관리 링크를 확인해 주세요.`, manage: true };
    case 'BOOKING_CANCELLED':
      return {
        subject: `[왕비집] 예약이 취소되었습니다 (${ctx.reservationCode})`,
        heading: '예약 취소',
        intro: `${name}님, 예약(${rc})이 취소되었습니다.`,
        extra:
          (ctx.depositAmountUsd ?? 0) > 0
            ? `<strong>보증금 처리:</strong> 위약금 ${ctx.penaltyRate ?? 0}% (${formatUsd(ctx.penaltyAmountUsd)}), 해제 ${formatUsd(ctx.releaseAmountUsd)}. 카드사 반영까지 영업일 기준 3–7일이 걸릴 수 있습니다.`
            : '',
      };
    case 'MANAGE_LINK_RESEND':
      return { subject: `[왕비집] 예정된 예약 관리 링크`, heading: '예약 관리', intro: '왕비집에 예정된 예약 목록입니다:', details: false };
    case 'DEPOSIT_VOIDED':
      return { subject: `[왕비집] 보증금 가승인이 해제되었습니다 (${ctx.reservationCode})`, heading: '보증금 가승인 해제', intro: `${name}님, 보증금 가승인(${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)})이 전액 해제되었습니다(청구 $0). 카드 명세서 반영까지 영업일 기준 3–7일이 걸릴 수 있습니다.` };
    case 'DEPOSIT_CAPTURED':
      return { subject: `[왕비집] 보증금 위약금이 청구되었습니다 (${ctx.reservationCode})`, heading: '보증금 위약금 청구', intro: `${name}님, 예약 ${rc}에 대해 보증금 위약금 ${formatUsd(ctx.penaltyAmountUsd)} (${ctx.penaltyRate ?? 100}%)이 청구되었습니다.` };
    case 'DEPOSIT_REFUNDED':
      return { subject: `[왕비집] 보증금이 환불되었습니다 (${ctx.reservationCode})`, heading: '보증금 환불', intro: `${name}님, 예약 ${rc}에 대해 ${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)}이 환불 처리되었습니다.` };
    case 'PAYMENT_EXPIRED_VOIDED':
      return { subject: `[왕비집] 만료된 가승인이 자동 해제되었습니다 (${ctx.reservationCode})`, heading: '만료된 결제 가승인 해제', intro: `${name}님, ${PAYMENT_TTL_MINUTES}분 결제 시간이 확정 전에 만료되어 가승인(${formatUsd(ctx.depositAmountUsd)})이 자동 해제되었습니다(청구 $0).` };
  }
}

export function renderSystemEmail(
  code: SystemEmailTemplateCode,
  ctx: TemplateContext,
): { subject: string; html: string } {
  const lang = mailLocale(ctx.locale);
  const c = (lang === 'ko' ? copyKo : copyEn)(code, ctx);
  const list = code === 'MANAGE_LINK_RESEND' ? `<ul style="padding-left:18px;">${resendList(ctx, lang)}</ul>` : '';
  const extra = c.extra
    ? `<p style="margin:12px 0;padding:12px;background:#faf8f5;border-radius:8px;font-size:13px;">${c.extra}</p>`
    : '';
  const html = wrapBrandEmailHtml(
    c.subject,
    `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">${c.heading}</h2>
         <p style="margin:0 0 12px;">${c.intro}</p>
         ${list}${c.details === false ? '' : reservationDetailsTable(ctx, lang)}
         ${extra}${c.manage ? manageButton(ctx.manageUrl, lang) : ''}`,
    lang,
    ctx.logoUrl,
  );
  return { subject: c.subject, html };
}

export interface TelegramReservationMessageInput {
  tag: '[신규]' | '[변경]' | '[취소]' | '[노쇼]' | '[지점 이동]' | '[보증금]' | '[재발송]';
  branchNameKo: string;
  reservationCode: string;
  reservedDate: string;
  slotTime: string;
  pax: number;
  guestName: string;
  guestPhone: string;
  depositStatus: string;
  depositAmountUsd?: number;
  capturedAmountUsd?: number | null | undefined;
  notes?: string | null;
  internalNotes?: string | null;
  extraLine?: string | null;
  consoleUrl?: string;
}

const TAG_EMOJI: Record<TelegramReservationMessageInput['tag'], string> = {
  '[신규]': '🟢',
  '[변경]': '🟡',
  '[취소]': '🔴',
  '[노쇼]': '⚫',
  '[지점 이동]': '🔵',
  '[보증금]': '💳',
  '[재발송]': '🔁',
};

// Staff-facing Korean deposit labels: no DB enums; every no-charge ending is just '가승인 취소'.
export const DEPOSIT_STATUS_KO: Record<string, string> = {
  PENDING: '결제 대기',
  AUTHORIZED: '가승인',
  CAPTURED: '승인',
  VOIDED: '가승인 취소',
  EXPIRED: '가승인 취소',
  TRANSFERRED: '가승인 취소',
  PARTIALLY_REFUNDED: '부분 환불',
  REFUNDED: '전액 환불',
  CAPTURE_DECLINED: '승인 거절',
};

// "가승인 $100.00" / "부분 승인 ($100.00 중 $50.00)" / "승인 $100.00" / "가승인 취소" / "승인 거절".
export function depositStatusKo(status: string, depositUsd?: number, capturedUsd?: number | null): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  if (status === 'AUTHORIZED' && depositUsd) return `가승인 ${usd(depositUsd)}`;
  if (status === 'CAPTURED' && capturedUsd != null) {
    return depositUsd && capturedUsd < depositUsd
      ? `부분 승인 (${usd(depositUsd)} 중 ${usd(capturedUsd)})`
      : `승인 ${usd(capturedUsd)}`;
  }
  return DEPOSIT_STATUS_KO[status] ?? status;
}

const KO_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

// "2026-12-07", "18:30" -> "2026-12-07 (월) 6:30 PM" (reservedDate is already a KST calendar date).
export function formatKoVisitDateTime(reservedDate: string, slotTime: string): string {
  const [h = 0, m = 0] = slotTime.split(':').map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${reservedDate} (${KO_WEEKDAYS[getKstDayOfWeek(reservedDate)]}) ${hour12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// Output is Telegram HTML (send with parseMode 'HTML'): every interpolated value is escaped.
// Never includes privateNotes or customer manageUrl (notification-and-template-policy.md 2).
export function formatReservationTelegramText(input: TelegramReservationMessageInput): string {
  const shortBranch = input.branchNameKo.replace('왕비집', '').trim() || input.branchNameKo;
  const emoji = TAG_EMOJI[input.tag] ?? 'ℹ️';
  const lines = [
    `${emoji} ${escapeHtml(input.tag)} ${escapeHtml(shortBranch)} 예약알림`,
    `- 예약번호: ${escapeHtml(input.reservationCode)}`,
    `- 방문일: ${escapeHtml(formatKoVisitDateTime(input.reservedDate, input.slotTime))}`,
    `- 이름: ${escapeHtml(input.guestName)}`,
    `- 인원: ${input.pax}명`,
    `- 연락처: ${escapeHtml(maskPhone(input.guestPhone))}`,
  ];
  // Deposit only exists for 9+ group bookings; 'NA' means no deposit, so omit the line.
  if (input.depositStatus !== 'NA') lines.push(`- 보증금: ${escapeHtml(depositStatusKo(input.depositStatus, input.depositAmountUsd, input.capturedAmountUsd))}`);
  if (input.extraLine) lines.push(`- ${escapeHtml(input.extraLine)}`);
  if (input.notes) lines.push(`- 고객메모:\n${escapeHtml(input.notes)}`);
  if (input.internalNotes) lines.push(`- 관리자메모:\n${escapeHtml(input.internalNotes)}`);
  const href = sanitizeHttpsUrl(input.consoleUrl);
  if (href) lines.push(`\n<a href="${href}">예약 상세보기</a>`);
  return lines.join('\n');
}
