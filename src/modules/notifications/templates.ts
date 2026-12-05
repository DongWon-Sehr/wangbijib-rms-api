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

export function wrapBrandEmailHtml(title: string, bodyInnerHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f8f7f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c1917;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e7e2da;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background:#8b2635;padding:18px 24px;color:#ffffff;">
              <div style="font-size:16px;font-weight:700;letter-spacing:0.3px;">WANGBIJIB · 왕비집</div>
              <div style="font-size:12px;opacity:0.88;margin-top:2px;">Premium Korean BBQ Reservation</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;font-size:14px;line-height:1.6;color:#292524;">
              ${bodyInnerHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 24px;background:#faf8f5;border-top:1px solid #e7e2da;font-size:11px;color:#78716c;">
              All reservation times are in Korea Standard Time (KST, UTC+9). Reply to wangbijib@gmail.com for assistance.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function reservationDetailsTable(ctx: TemplateContext): string {
  const mapLink = sanitizeHttpsUrl(ctx.branchGoogleLink);
  const rows: Array<[string, string]> = [
    ['Reservation Code', `<strong>${escapeHtml(ctx.reservationCode)}</strong>`],
    ['Branch', `${escapeHtml(ctx.branchNameEn)} (${escapeHtml(ctx.branchNameKo)})`],
    ['Date & Time (KST)', `${escapeHtml(ctx.reservationDate)} · ${escapeHtml(ctx.reservationTime)}`],
    ['Guests', `${ctx.pax}`],
  ];
  if (ctx.branchAddress) {
    rows.push([
      'Address',
      mapLink
        ? `${escapeHtml(ctx.branchAddress)} (<a href="${mapLink}" style="color:#8b2635;">Google Maps</a>)`
        : escapeHtml(ctx.branchAddress),
    ]);
  }
  if ((ctx.depositAmountUsd ?? 0) > 0) {
    rows.push(['Deposit Hold', formatUsd(ctx.depositAmountUsd)]);
  }
  if (ctx.notes) {
    rows.push(['Special Request', escapeHtml(ctx.notes).replaceAll('\n', '<br>')]);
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

function manageButton(url?: string): string {
  const safe = sanitizeHttpsUrl(url);
  if (!safe) return '';
  return `<p style="margin:20px 0;"><a href="${safe}" style="display:inline-block;background:#8b2635;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px;font-size:13px;">Manage / Modify Reservation</a></p>`;
}

export function renderSystemEmail(
  code: SystemEmailTemplateCode,
  ctx: TemplateContext,
): { subject: string; html: string } {
  const name = escapeHtml(ctx.customerName);
  switch (code) {
    case 'BOOKING_CONFIRMED': {
      const subject = `[Wangbijib] Reservation Confirmed (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Reservation Confirmed</h2>
         <p style="margin:0 0 12px;">Dear ${name}, your reservation at Wangbijib has been confirmed.</p>
         ${reservationDetailsTable(ctx)}
         ${manageButton(ctx.manageUrl)}`,
      );
      return { subject, html };
    }
    case 'BOOKING_MODIFIED': {
      const subject = `[Wangbijib] Reservation Updated (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Reservation Updated</h2>
         <p style="margin:0 0 12px;">Dear ${name}, your reservation details have been updated.</p>
         ${reservationDetailsTable(ctx)}
         ${manageButton(ctx.manageUrl)}`,
      );
      return { subject, html };
    }
    case 'BOOKING_TRANSFERRED': {
      const subject = `[Wangbijib] Reservation Moved to ${ctx.branchNameEn} (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Reservation Branch Updated</h2>
         <p style="margin:0 0 12px;">Dear ${name}, your reservation has been moved to <strong>${escapeHtml(ctx.branchNameEn)}</strong>. Please note your new reservation code and link below.</p>
         ${reservationDetailsTable(ctx)}
         ${manageButton(ctx.manageUrl)}`,
      );
      return { subject, html };
    }
    case 'BOOKING_CANCELLED': {
      const subject = `[Wangbijib] Reservation Cancelled (${ctx.reservationCode})`;
      const penaltyHtml =
        (ctx.depositAmountUsd ?? 0) > 0
          ? `<p style="margin:12px 0;padding:12px;background:#faf8f5;border-radius:8px;font-size:13px;">
              <strong>Deposit Summary:</strong> Penalty ${ctx.penaltyRate ?? 0}% (${formatUsd(ctx.penaltyAmountUsd)}), Released ${formatUsd(ctx.releaseAmountUsd)}. Card issuer reflection may take 3–7 business days.
            </p>`
          : '';
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Reservation Cancelled</h2>
         <p style="margin:0 0 12px;">Dear ${name}, your reservation (${escapeHtml(ctx.reservationCode)}) has been cancelled.</p>
         ${reservationDetailsTable(ctx)}
         ${penaltyHtml}`,
      );
      return { subject, html };
    }
    case 'MANAGE_LINK_RESEND': {
      const subject = `[Wangbijib] Your Upcoming Reservation Link(s)`;
      const items = ctx.extraReservations?.length
        ? ctx.extraReservations
            .map(
              (r) =>
                `<li style="margin-bottom:10px;"><strong>${escapeHtml(r.reservationCode)}</strong> · ${escapeHtml(r.branchNameEn)} · ${escapeHtml(r.reservationDate)} ${escapeHtml(r.reservationTime)} (${r.pax} guests)<br><a href="${sanitizeHttpsUrl(r.manageUrl)}" style="color:#8b2635;">Open Manage Page</a></li>`,
            )
            .join('')
        : `<li>${escapeHtml(ctx.reservationCode)} — <a href="${sanitizeHttpsUrl(ctx.manageUrl)}" style="color:#8b2635;">Open Manage Page</a></li>`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Manage Your Reservation</h2>
         <p style="margin:0 0 12px;">Here are your active upcoming reservations at Wangbijib:</p>
         <ul style="padding-left:18px;">${items}</ul>`,
      );
      return { subject, html };
    }
    case 'DEPOSIT_VOIDED': {
      const subject = `[Wangbijib] Deposit Hold Released (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Deposit Hold Released</h2>
         <p style="margin:0 0 12px;">Dear ${name}, your deposit hold (${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)}) has been fully released ($0 charged). Reflection on your card statement may take 3–7 business days.</p>
         ${reservationDetailsTable(ctx)}`,
      );
      return { subject, html };
    }
    case 'DEPOSIT_CAPTURED': {
      const subject = `[Wangbijib] Deposit Penalty Charged (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Deposit Penalty Charged</h2>
         <p style="margin:0 0 12px;">Dear ${name}, a deposit penalty of ${formatUsd(ctx.penaltyAmountUsd)} (${ctx.penaltyRate ?? 100}%) has been captured for reservation ${escapeHtml(ctx.reservationCode)}.</p>
         ${reservationDetailsTable(ctx)}`,
      );
      return { subject, html };
    }
    case 'DEPOSIT_REFUNDED': {
      const subject = `[Wangbijib] Deposit Refunded (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Deposit Refunded</h2>
         <p style="margin:0 0 12px;">Dear ${name}, a refund of ${formatUsd(ctx.releaseAmountUsd ?? ctx.depositAmountUsd)} has been processed for reservation ${escapeHtml(ctx.reservationCode)}.</p>
         ${reservationDetailsTable(ctx)}`,
      );
      return { subject, html };
    }
    case 'PAYMENT_EXPIRED_VOIDED': {
      const subject = `[Wangbijib] Expired Hold Automatically Released (${ctx.reservationCode})`;
      const html = wrapBrandEmailHtml(
        subject,
        `<h2 style="margin:0 0 8px;font-size:18px;color:#1c1917;">Expired Payment Hold Released</h2>
         <p style="margin:0 0 12px;">Dear ${name}, because the 15-minute checkout window expired before confirmation, your authorization hold (${formatUsd(ctx.depositAmountUsd)}) was automatically voided ($0 charged).</p>
         ${reservationDetailsTable(ctx)}`,
      );
      return { subject, html };
    }
  }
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
  if (input.depositStatus !== 'NA') lines.push(`- 보증금: ${escapeHtml(input.depositStatus)}`);
  if (input.extraLine) lines.push(`- ${escapeHtml(input.extraLine)}`);
  if (input.notes) lines.push(`- 고객메모:\n${escapeHtml(input.notes)}`);
  if (input.internalNotes) lines.push(`- 관리자메모:\n${escapeHtml(input.internalNotes)}`);
  const href = sanitizeHttpsUrl(input.consoleUrl);
  if (href) lines.push(`\n<a href="${href}">예약 상세보기</a>`);
  return lines.join('\n');
}
