import { PAYMENT_TTL_MINUTES, VISIT_REMINDER_KST_TIME } from '../../config/constants.js';
import { maskPhone } from '../auth/pii-masking.js';
import { getKstDayOfWeek } from '../slots/policy.js';
import { deadlineForDisplay } from '../payments/policy.js';

export const SYSTEM_EMAIL_TEMPLATE_CODES = [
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
  'DEPOSIT_AUTH_FAILED',
  'DEPOSIT_HOLD_PLACED',
  'DEPOSIT_REQUESTED',
  'PAX_INCREASE_REQUESTED',
  'DEPOSIT_AMOUNT_CHANGED',
] as const;
export type SystemEmailTemplateCode = (typeof SYSTEM_EMAIL_TEMPLATE_CODES)[number];

export interface TemplateContext {
  customerName: string;
  pax: number;
  reservationCode: string;
  reservationDate: string;
  reservationTime: string;
  branchNameEn: string;
  /** Only for the staff-template variable [[branch_name_ko]]; system mails never show it. */
  branchNameKo?: string;
  branchAddress: string;
  branchGoogleLink?: string | null;
  /** Promotion the guest booked with (reservations.promo_text, English) for [[promo]]; empty = no promotion row. */
  promo?: string | null;
  depositAmountUsd?: number;
  depositStatus?: string;
  /** When the saved card will be held (shown only while depositStatus is CARD_SAVED). */
  depositHoldAt?: Date;
  /** When an owed deposit (DEPOSIT_PENDING) must be paid: [[deposit_notice]] of DEPOSIT_REQUESTED. */
  depositDueAt?: Date;
  cancelReason?: string | null;
  penaltyRate?: number;
  penaltyAmountUsd?: number;
  releaseAmountUsd?: number;
  manageUrl?: string;
  /** Booking site home (https), for [[booking_url]] "book again" links. */
  bookingUrl?: string;
  /** Absolute https URL of the header logo (booking origin); omitted → text-only header. */
  logoUrl?: string;
  notes?: string | null;
  altBranchNameEn?: string | null;
  altBranchAddress?: string | null;
  altBranchGoogleLink?: string | null;
  customNote?: string | null;
  /** BOOKING_MODIFIED only: guest-visible fields whose value changed, plain text ([[change_summary]]). */
  changes?: ChangeRow[];
}

export interface ChangeRow {
  label: string;
  before: string;
  after: string;
}

/** Rows whose before and after differ; unchanged fields are dropped. */
export function changedRows(rows: ChangeRow[]): ChangeRow[] {
  return rows.filter((r) => r.before !== r.after);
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

/**
 * Telegram HTML console link. Telegram only links public https URLs (a localhost href renders as plain,
 * unclickable text), so non-https origins (local dev) get the raw URL to copy instead.
 */
export function consoleLinkLine(url: string, label = '예약 상세보기'): string {
  const href = url.startsWith('https://') ? sanitizeHttpsUrl(url) : '';
  if (href) return `<a href="${href}">${escapeHtml(label)}</a>`;
  return url.startsWith('http://') ? `${escapeHtml(label)}: ${escapeHtml(url)}` : '';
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

/**
 * Replaces [[key]] tokens. Block tokens ([[reservation_details]], [[manage_button]], [[deposit_notice]])
 * render HTML only, so they are empty in subjects. [[signature]] is the shared signature HTML (signatureFor), inserted
 * as is: like every value here it is not scanned again, so `[[...]]` or data-if inside it stays untouched.
 */
export function renderVariables(
  template: string,
  ctx: TemplateContext,
  isHtml: boolean,
  depositNoticeHtml = '',
  signatureHtml = '',
): string {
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
    // Staff templates render exactly as written: [[branch_name_ko]] stays the Korean name.
    branch_name_ko: esc(ctx.branchNameKo ?? ''),
    branch_address: esc(ctx.branchAddress),
    branch_google_link: isHtml
      ? sanitizeHttpsUrl(ctx.branchGoogleLink)
      : (ctx.branchGoogleLink ?? ''),
    promo: esc(ctx.promo ?? ''),
    deposit_amount: formatUsd(ctx.depositAmountUsd),
    deposit_status: esc(ctx.depositStatus ?? 'NA'),
    penalty_rate: `${ctx.penaltyRate ?? 0}%`,
    penalty_amount: formatUsd(ctx.penaltyAmountUsd),
    release_amount: formatUsd(ctx.releaseAmountUsd),
    manage_url: isHtml ? sanitizeHttpsUrl(ctx.manageUrl) : (ctx.manageUrl ?? ''),
    booking_url: isHtml ? sanitizeHttpsUrl(ctx.bookingUrl) : (ctx.bookingUrl ?? ''),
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
    reservation_details: isHtml ? reservationDetailsTable(ctx) : '',
    manage_button: isHtml ? manageButton(ctx.manageUrl) : '',
    // Only the automatic cancel names its reason; guest/staff reasons stay internal (BOOKING_CANCELLED).
    cancel_reason: ctx.cancelReason === 'DEPOSIT_AUTH_FAILED'
      ? 'This reservation was cancelled automatically because the deposit hold could not be placed on your card by the deadline (11:59 PM Korea time, 3 days before the visit). Nothing was charged. You are welcome to book again.'
      : ctx.cancelReason === 'DEPOSIT_UNPAID'
        ? 'This reservation was cancelled automatically because the deposit was not paid by the deadline (11:59 PM Korea time, 3 days before the visit). Nothing was charged. You are welcome to book again.'
        : '',
    change_summary: isHtml ? changeSummaryTable(ctx.changes ?? []) : '',
    signature: isHtml ? signatureHtml : '',
    deposit_notice: isHtml && depositNoticeHtml
      ? `<p style="margin:12px 0;padding:12px;background:#faf8f5;border-radius:8px;font-size:13px;">${depositNoticeHtml}</p>`
      : '',
  };

  // A $0 deposit renders "$0 USD", but a data-if="deposit_amount" row should still hide.
  const isEmpty = (key: string) => key === 'deposit_amount' ? !(ctx.depositAmountUsd ?? 0) : !map[key];
  // data-if="a,b": dropped only when every listed value is empty (a row holding several variables).
  // shortcut: lazy match to the first closing tag of the same name, so nesting the same tag inside a data-if element breaks; fine for preset rows.
  const dropEmpty = (html: string, tags: string) =>
    html.replace(
      new RegExp(`<(${tags})\\b[^>]*\\sdata-if="([a-z0-9_,]+)"[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi'),
      (el: string, _tag: string, keys: string) =>
        keys.toLowerCase().split(',').filter(Boolean).every(isEmpty) ? '' : el,
    );
  // Inline elements first so a data-if span inside a kept data-if row is still evaluated.
  const visible = dropEmpty(dropEmpty(template, 'span|a'), 'tr|p|div');
  return visible.replace(/\[\[([a-z0-9_]+)\]\]/gi, (_, key: string) => map[key.toLowerCase()] ?? '');
}

// notification-and-template-policy.md 4.1: mail has no language concept; one English copy is sent as defined.
const LABELS = {
  code: 'Reservation Code',
  branch: 'Branch',
  when: 'Date & Time',
  guests: 'Guests',
  address: 'Address',
  deposit: 'Deposit',
  notes: 'Special Request',
  manage: 'Manage / Modify Reservation',
  tagline: 'Premium Korean BBQ Reservation',
  footer: 'All reservation times are in Korea time. Reply to wangbijib@gmail.com for assistance.',
} as const;

let mailAssetOrigin = '';
/** Set once at startup from API_BASE_URL (incl. /api/v1). */
export function setMailAssetOrigin(origin: string): void {
  mailAssetOrigin = origin.replace(/\/$/, '');
}

// Email clients fetch the logo remotely (alt text covers blocked images). Sent mails and the console preview use the
// same URL, served by this API from assets/public/brand (GET /api/v1/assets/brand/wangbijib-logo.png).
export function brandLogoUrl(): string {
  return mailAssetUrl('brand/wangbijib-logo.png');
}

/** Absolute URL of a file under GET /api/v1/assets/ for this environment (API_BASE_URL). */
export function mailAssetUrl(path: string): string {
  return `${mailAssetOrigin}/assets/${path}`;
}

export function wrapBrandEmailHtml(title: string, bodyInnerHtml: string, logoUrl?: string): string {
  const L = LABELS;
  const logo = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" width="126" height="48" alt="WANGBIJIB · 왕비집" style="display:block;margin:0 auto 8px;border:0;outline:none;text-decoration:none;height:48px;width:126px;" />`
    : '';
  return `<!DOCTYPE html>
<html>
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

function reservationDetailsTable(ctx: TemplateContext): string {
  const L = LABELS;
  const mapLink = sanitizeHttpsUrl(ctx.branchGoogleLink);
  const rows: Array<[string, string]> = [
    [L.code, `<strong>${escapeHtml(ctx.reservationCode)}</strong>`],
    [L.branch, escapeHtml(ctx.branchNameEn)],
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
  if (ctx.promo) rows.push(['Promotion', escapeHtml(ctx.promo)]);
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;border:1px solid #e7e2da;border-radius:10px;border-collapse:separate;">
    ${rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">${k}</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">${v}</td></tr>`,
      )
      .join('')}
  </table>`;
}

// Old value struck through (inline style: some mail clients ignore <s>), new value bold. Empty values show as "—".
function changeSummaryTable(rows: ChangeRow[]): string {
  if (!rows.length) return '';
  const val = (v: string) => (v ? escapeHtml(v).replaceAll('\n', '<br>') : '—');
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;border:1px solid #e7e2da;border-radius:10px;border-collapse:separate;"><tbody><tr><td colspan="2" style="padding:8px 12px;font-size:12px;font-weight:700;color:#1c1917;background:#faf8f5;border-bottom:1px solid #f5f5f4;">What changed</td></tr>${rows
    .map(
      (r) =>
        `<tr><td style="${TD_LABEL}">${escapeHtml(r.label)}</td><td style="${TD_VALUE}"><s style="color:#a8a29e;text-decoration:line-through;">${val(r.before)}</s> → <strong>${val(r.after)}</strong></td></tr>`,
    )
    .join('')}</tbody></table>`;
}

function manageButton(url: string | undefined): string {
  const safe = sanitizeHttpsUrl(url);
  if (!safe) return '';
  return `<p style="margin:20px 0;text-align:center;"><a href="${safe}" style="display:inline-block;background:#8b2635;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px;font-size:13px;">${LABELS.manage}</a></p>`;
}

// Editor preset blocks (console "블록" menu): plain editable HTML with inline variables, same look as the
// legacy [[reservation_details]] / [[manage_button]] blocks. Rows with data-if="<key>" are dropped when that value is empty.
const TD_LABEL = 'padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;';
const TD_VALUE = 'padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;';
const presetRow = (label: string, value: string, dataIf?: string) =>
  `<tr${dataIf ? ` data-if="${dataIf}"` : ''}><td style="${TD_LABEL}">${label}</td><td style="${TD_VALUE}">${value}</td></tr>`;

export const MAIL_TEMPLATE_PRESETS = {
  reservation_details: {
    name: '예약 상세 표 (값이 없는 예약금·주소·요청사항·프로모션 행은 발송 시 숨김)',
    html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;border:1px solid #e7e2da;border-radius:10px;border-collapse:separate;"><tbody>${[
      presetRow('Reservation Code', '<strong>[[reservation_code]]</strong>'),
      presetRow('Branch', '[[branch_name_en]]'),
      presetRow('Date &amp; Time', '[[reservation_date]] · [[reservation_time]]'),
      presetRow('Guests', '[[pax]]'),
      presetRow('Address', '[[branch_address]]<span data-if="branch_google_link"> (<a href="[[branch_google_link]]" style="color:#8b2635;">Google Maps</a>)</span>', 'branch_address'),
      presetRow('Deposit', '[[deposit_amount]]', 'deposit_amount'),
      presetRow('Special Request', '[[notes]]', 'notes'),
      presetRow('Promotion', '[[promo]]', 'promo'),
    ].join('')}</tbody></table>`,
  },
  manage_button: {
    name: '예약 관리 버튼 (링크는 고객별 관리 링크, 글자는 수정 가능)',
    html: `<p data-if="manage_url" style="margin:20px 0;text-align:center;"><a href="[[manage_url]]" style="display:inline-block;background:#8b2635;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px;font-size:13px;">Manage / Modify Reservation</a></p>`,
  },
} as const;
export type MailTemplatePresetKey = keyof typeof MAIL_TEMPLATE_PRESETS;

const CUSTOMER_VARS = ['customer_name', 'pax', 'reservation_code', 'reservation_date', 'reservation_time', 'notes', 'promo', 'manage_url', 'booking_url'];
const BRANCH_VARS = ['branch_name_en', 'branch_name_ko', 'branch_address', 'branch_google_link'];
const DEPOSIT_VARS = ['deposit_amount', 'deposit_status', 'penalty_rate', 'penalty_amount', 'release_amount'];
// signature: the shared mail signature (GET/PUT /admin/mail-signature), body only.
const BASE_VARS = [...CUSTOMER_VARS, ...BRANCH_VARS, ...DEPOSIT_VARS, 'signature'];

export interface SystemMailTemplateDef {
  name: string;
  description: string;
  variables: string[];
}

// Automatic mail metadata (console name/description, allowed variables). The subject/body live only in
// mail_templates (system_code rows, initial content in infra/db/seed-data/mail-templates.json).
export const SYSTEM_MAIL_TEMPLATES: Record<SystemEmailTemplateCode, SystemMailTemplateDef> = {
  BOOKING_CONFIRMED: {
    name: '예약 확정',
    description: '고객이 예약을 마쳤을 때, 직원이 예약을 등록했을 때, 예약 상세에서 확정 메일을 재발송하거나 이메일을 정정했을 때 발송합니다. [[deposit_notice]]는 카드만 저장된 예약(방문 3일 전 가승인 예정)일 때만 가승인 일시·실패 시 자동 취소 안내 문단으로 채워집니다.',
    variables: [...BASE_VARS, 'deposit_notice'],
  },
  BOOKING_MODIFIED: {
    name: '예약 변경',
    description: '고객이 관리 링크에서 예약을 바꾸거나 직원이 날짜·시간·인원 등을 수정했을 때 발송합니다. [[change_summary]]는 바뀐 항목만 이전 값(취소선) → 새 값 표로 채워집니다(바뀐 항목이 없으면 빈 값). [[deposit_notice]]는 카드만 저장된 예약일 때만 (바뀐 방문일 기준) 가승인 일시 안내로 채워집니다.',
    variables: [...BASE_VARS, 'change_summary', 'deposit_notice'],
  },
  BOOKING_CANCELLED: {
    name: '예약 취소',
    description: '고객 또는 직원이 예약을 취소했을 때, 예약금 가승인 실패 후 기한 내 재결제가 없어 시스템이 취소했을 때 발송합니다. 예약금 결과(해제·청구)는 적지 않고 결제사 처리 성공 후 예약금 메일로 따로 안내합니다. [[cancel_reason]]은 시스템 자동 취소일 때만 취소 사유로 채워집니다.',
    variables: [...BASE_VARS, 'cancel_reason'],
  },
  BOOKING_TRANSFERRED: {
    name: '지점 이동',
    description: '직원이 예약을 다른 지점으로 옮겼을 때 새 예약번호·관리 링크와 함께 발송합니다.',
    variables: BASE_VARS,
  },
  VISIT_REMINDER: {
    name: '방문 전날 리마인더',
    description: `방문 전날 ${VISIT_REMINDER_KST_TIME}부터 다음 날 방문하는 확정 예약에 한 번씩 자동 발송합니다. 방문일이 바뀌면 새 방문일 전날 다시 발송합니다. 방문 전날에 잡거나 방문일을 바꾼 예약은 확정·변경 메일을 막 받았으므로 보내지 않습니다.`,
    variables: BASE_VARS,
  },
  MANAGE_LINK_RESEND: {
    name: '예약 관리 링크 재발송',
    description: '고객이 예약 조회 화면에서 관리 링크 재발송을 요청했을 때 다가오는 예약(고객당 1건)과 관리 링크를 보냅니다.',
    variables: BASE_VARS,
  },
  DEPOSIT_VOIDED: {
    name: '예약금 가승인 해제',
    description: '예약금 가승인을 전액 해제했을 때(방문 후 자동 해제, 직원 해제 등) 발송합니다.',
    variables: BASE_VARS,
  },
  DEPOSIT_CAPTURED: {
    name: '취소 수수료 청구',
    description: '취소·노쇼로 예약금 일부 또는 전액을 청구했을 때 발송합니다. [[deposit_notice]]는 일부만 청구해 나머지를 해제했을 때 채워집니다.',
    variables: [...BASE_VARS, 'deposit_notice'],
  },
  DEPOSIT_REFUNDED: {
    name: '예약금 환불',
    description: '청구된 예약금을 환불했을 때 발송합니다.',
    variables: BASE_VARS,
  },
  PAYMENT_EXPIRED_VOIDED: {
    name: '결제 시간 초과 가승인 해제',
    description: `결제 제한 시간(${PAYMENT_TTL_MINUTES}분)이 지나 예약이 만들어지지 않았는데 고객이 PayPal 승인을 늦게 완료해 카드 가승인이 잡힌 경우, 시스템이 가승인을 자동 해제하고 발송합니다(결제를 하지 않은 고객에게는 발송하지 않음). 확정 메일로 착각하지 않도록 예약 상세 표 대신 경고 상자와 다시 예약하기 버튼을 둡니다.`,
    variables: BASE_VARS,
  },
  DEPOSIT_AUTH_FAILED: {
    name: '예약금 가승인 실패',
    description: '예약 때 저장한 카드로 방문 3일 전에 예약금 가승인을 걸었는데 카드사가 거절했을 때 발송합니다(Stripe 결제 건만 해당). 예약은 유지되며, 방문 3일 전 23:59까지 예약 관리 화면에서 카드를 다시 입력하지 않으면 예약이 자동 취소된다고 안내합니다.',
    variables: BASE_VARS,
  },
  DEPOSIT_HOLD_PLACED: {
    name: '예약금 가승인 완료',
    description: '예약 때 저장한 카드로 방문 3일 전에 예약금 가승인이 걸렸을 때 발송합니다(Stripe 카드 저장 건만 해당). 예약할 때 바로 가승인된 건에는 보내지 않습니다.',
    variables: BASE_VARS,
  },
  DEPOSIT_REQUESTED: {
    name: '예약금 결제 요청',
    description: '예약금을 아직 결제하지 않은 예약금 대상 예약(결제 대기)에 발송합니다 — 직원이 콘솔에서 예약금 대상 인원으로 만들거나 예약금이 없던 인원에서 예약금 대상 인원으로 수정했을 때, 결제 대기 예약을 지점 이동했을 때, 이전 홈페이지 예약을 가져올 때 1회 발송합니다. 직원 요청의 결제 기한은 요청 후 1시간(리마인더 없음), 이관 예약은 방문 3일 전 23:59이며 이관 예약만 기한 전날 10:00 KST부터 리마인더로 1회 더 발송합니다. 기한까지 예약 관리 화면에서 결제하지 않으면 자동 취소된다고 안내합니다. [[deposit_notice]]는 그 예약의 결제 기한 일시(KST)로 채워집니다.',
    variables: [...BASE_VARS, 'deposit_notice'],
  },
  PAX_INCREASE_REQUESTED: {
    name: '인원 변경 예약금 결제 요청',
    description: '직원이 콘솔에서 인원을 예약금 구간이 오르도록 늘렸을 때(예약금 없음 → 예약금 대상 인원, 8인 → 9인, 11인 → 21인 등) 발송합니다. 늘린 인원은 고객이 1시간 안에 예약 관리 화면에서 새 인원 기준 예약금을 결제해야 반영되고, 결제하지 않으면 예약은 원래 인원 그대로 유지된다고 안내합니다(자동 취소 없음). [[pax]]·[[deposit_amount]]는 요청한 새 인원·예약금, [[change_summary]]는 인원 이전 값 → 새 값, [[deposit_notice]]는 결제 기한 일시(KST)로 채워집니다.',
    variables: [...BASE_VARS, 'change_summary', 'deposit_notice'],
  },
  DEPOSIT_AMOUNT_CHANGED: {
    name: '예약금 변경 안내',
    description: '직원이 콘솔에서 인원을 늘려 아직 가승인되지 않은 예약금(결제 대기·가승인 실패·카드 저장)이 올랐을 때 이 편집의 예약 변경 메일 대신 발송합니다. 결제 대기·가승인 실패: 늘린 인원은 바로 반영되지 않고, 원래 결제 기한까지 예약 관리 화면에서 새 인원 기준 예약금을 결제해야 반영되며, 기한까지 결제하지 않으면 예약이 무료로 자동 취소된다고 안내합니다. 카드 저장: 늘린 인원은 바로 반영되고 방문 3일 전 저장된 카드로 새 금액이 가승인된다고 안내합니다(결제할 것이 없어 [[manage_url]]이 비어 결제 버튼이 숨겨집니다). 인원을 줄이거나 고객이 직접 바꾼 경우에는 보내지 않습니다. [[pax]]·[[deposit_amount]]는 새(요청한) 인원·예약금, [[change_summary]]는 바뀐 항목의 이전 값 → 새 값, [[deposit_notice]]는 위 두 경우의 안내 문단(결제 대기·가승인 실패는 결제 기한 일시(KST) 포함)입니다.',
    variables: [...BASE_VARS, 'change_summary', 'deposit_notice'],
  },
};

/** Code-computed [[deposit_notice]] (empty unless the case applies) and per-code variable defaults. */
function systemContext(code: SystemEmailTemplateCode, ctx: TemplateContext): { ctx: TemplateContext; depositNotice: string } {
  const deposit = ctx.depositAmountUsd ?? 0;
  // Card saved, hold placed later (Stripe, payment-and-deposit-policy.md 3.6). A hold placed at booking (PayPal, or
  // Stripe within 3 days of the visit) gets none of these: its mails stay as they were.
  if ((code === 'BOOKING_CONFIRMED' || code === 'BOOKING_MODIFIED') && ctx.depositStatus === 'CARD_SAVED' && ctx.depositHoldAt && deposit > 0) {
    const when = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(ctx.depositHoldAt);
    return {
      ctx,
      depositNotice: `<strong>Deposit:</strong> Nothing is held on your card today. A temporary hold of ${formatUsd(deposit)} will be placed on your saved card on <strong>${when} (Korea time)</strong>, 3 days before your visit. It is released after a normal visit and only charged if the cancellation policy applies.<br><br>If the hold cannot be placed, we will email you. You then have until 11:59 PM Korea time that day to enter your card details again; otherwise the reservation is cancelled automatically, free of charge.`,
    };
  }
  if (code === 'DEPOSIT_AMOUNT_CHANGED') {
    const when = (at: Date) =>
      new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
    // A saved card: the new size applied at once and there is nothing to pay now (no deadline, pay button [[manage_url]] hidden).
    if (ctx.depositStatus === 'CARD_SAVED') {
      const at = ctx.depositHoldAt ? ` on <strong>${when(ctx.depositHoldAt)} (Korea time)</strong>,` : '';
      return {
        ctx: { ...ctx, manageUrl: '' },
        depositNotice: `The restaurant has changed your party size to <strong>${ctx.pax}</strong> guests, and the deposit for your reservation is now <strong>${formatUsd(deposit)}</strong>.<br><br><strong>Nothing to pay now.</strong> The new deposit will be held on your saved card${at} 3 days before your visit. It is released after a normal visit and only charged if the cancellation policy applies.`,
      };
    }
    // Unpaid (DEPOSIT_PENDING / AUTH_FAILED): staff asked for a bigger party; it applies once paid by the original deadline,
    // and unpaid the reservation is cancelled (payment-and-deposit-policy.md 3.4.1). [[pax]]/[[deposit_amount]] are the requested ones.
    const due = ctx.depositDueAt ? `<strong>${when(deadlineForDisplay(ctx.depositDueAt))} (Korea time)</strong>` : 'the payment deadline';
    return {
      ctx,
      depositNotice: `The restaurant has asked to change your party size to <strong>${ctx.pax}</strong> guests. The deposit for the new party size is <strong>${formatUsd(deposit)}</strong>, and the change is confirmed once it is paid.<br><br><strong>Please pay the deposit from the button below by</strong> ${due}. If it is not paid by then, your reservation will be cancelled automatically, free of charge. The deposit is a temporary hold on your card: it is released after your visit and only charged if the cancellation policy applies.`,
    };
  }
  if (code === 'DEPOSIT_REQUESTED' || code === 'PAX_INCREASE_REQUESTED') {
    // The reservation's own deadline (payment-and-deposit-policy.md 3.6); 00:00 KST reads as 11:59 PM the day before.
    const when = ctx.depositDueAt
      ? new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(deadlineForDisplay(ctx.depositDueAt))
      : null;
    return { ctx, depositNotice: `<strong>Payment deadline:</strong> ${when ? `${when} (Korea time)` : 'see the link below'}.` };
  }
  if (code === 'DEPOSIT_CAPTURED') {
    // Context has no capture reason (cancel vs no-show), so the fee name stays neutral.
    const rate = ctx.penaltyRate ?? 100;
    const remaining = deposit - (ctx.penaltyAmountUsd ?? 0);
    const notice = rate < 100 && remaining > 0 ? `The remaining ${formatUsd(remaining)} hold has been released and will not be charged.` : '';
    return { ctx: { ...ctx, penaltyRate: rate }, depositNotice: notice };
  }
  if (code === 'DEPOSIT_VOIDED' || code === 'DEPOSIT_REFUNDED') {
    return { ctx: { ...ctx, releaseAmountUsd: ctx.releaseAmountUsd ?? deposit }, depositNotice: '' };
  }
  return { ctx, depositNotice: '' };
}

/** Renders an automatic mail from its mail_templates row (system_code = code). */
export function renderSystemEmail(
  code: SystemEmailTemplateCode,
  ctx: TemplateContext,
  template: { subject: string; bodyHtml: string; signatureHtml?: string },
): { subject: string; html: string } {
  const { ctx: c, depositNotice } = systemContext(code, ctx);
  const subject = renderVariables(template.subject, c, false);
  const body = renderVariables(template.bodyHtml, c, true, depositNotice, template.signatureHtml);
  return { subject, html: wrapBrandEmailHtml(subject, body, c.logoUrl) };
}

// Header title of a reservation Telegram message: "{emoji} [{지점}] {title}".
export type TelegramTitle =
  | '신규 예약'
  | '예약 변경'
  | '예약 취소'
  | '노쇼'
  | '지점 이동'
  | '취소 복구'
  | '예약금 가승인'
  | '예약금 가승인 실패'
  | '예약금 미결제'
  | '예약금 100% 환불'
  | '방문완료 / 예약금 100% 환불'
  | `노쇼 / 가승인 ${50 | 100}% 매입`
  | '예약 취소 / 예약금 100% 환불'
  | `예약 취소 / 예약금 ${50 | 100}% 매입`
  | `예약금 ${50 | 100}% 매입`
  | '예약금 환불'
  | '예약금 매입 거절';

export interface TelegramReservationMessageInput {
  title: TelegramTitle;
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
  /** Promotion the guest booked with: "- 프로모션: …" line when set. */
  promoText?: string | null;
  extraLine?: string | null;
  consoleUrl?: string;
  /** [변경] only: values before the change; a line whose shown value differs gets "<s>old</s> → new". */
  previous?: TelegramPreviousValues;
}

export type TelegramPreviousValues = Pick<
  TelegramReservationMessageInput,
  'reservedDate' | 'slotTime' | 'pax' | 'guestName' | 'guestPhone' | 'depositStatus' | 'depositAmountUsd' | 'notes' | 'internalNotes'
>;

// Keyed by the event part of the title (before " / "), so "예약 취소 / 예약금 50% 매입" is 🔴 like "예약 취소".
// Anything else is a deposit-only message (💳).
const TITLE_EMOJI: Record<string, string> = {
  '신규 예약': '🟢',
  '취소 복구': '🟢',
  '예약 변경': '🟡',
  '예약 취소': '🔴',
  '노쇼': '⚫',
  '지점 이동': '🔵',
  '방문완료': '✅',
  '예약금 가승인 실패': '⚠️',
  '예약금 미결제': '⚠️',
  '예약금 매입 거절': '⚠️',
};
// Also the web push title (push.ts), so both staff channels lead with the same "{emoji} [{지점}] {title}".
export const telegramTitleEmoji = (title: string): string => TITLE_EMOJI[title.split(' / ')[0]!] ?? '💳';

// Title of the deposit-result message, from what the outbox did and the reservation's state.
// Follows the status message (예약 취소 / 노쇼) once the provider call is done; the title says why.
export function depositTelegramTitle(
  notice: 'DEPOSIT_VOIDED' | 'DEPOSIT_CAPTURED' | 'DEPOSIT_REFUNDED' | 'PAYMENT_EXPIRED_VOIDED',
  status: string,
  reservedDate: string,
  todayKst: string,
  penaltyRate?: number,
): TelegramTitle {
  if (notice === 'DEPOSIT_REFUNDED') return '예약금 환불';
  if (notice === 'DEPOSIT_CAPTURED') {
    const rate = penaltyRate === 50 ? 50 : 100;
    if (status === 'NO_SHOW') return `노쇼 / 가승인 ${rate}% 매입`;
    return status === 'CANCELLED' ? `예약 취소 / 예약금 ${rate}% 매입` : `예약금 ${rate}% 매입`;
  }
  if (status === 'CANCELLED') return '예약 취소 / 예약금 100% 환불';
  // The D+2 auto void (and a staff release after the visit day) runs on a CONFIRMED booking whose day has passed.
  return reservedDate < todayKst ? '방문완료 / 예약금 100% 환불' : '예약금 100% 환불';
}

// Staff-facing Korean deposit labels: no DB enums. A charge is '매입', a hold released without charge is '환불';
// a hold moved to the new reservation by a branch transfer stays '가승인 취소' (nothing went back to the guest).
export const DEPOSIT_STATUS_KO: Record<string, string> = {
  PENDING: '결제 대기',
  AUTHORIZED: '가승인',
  CAPTURED: '매입',
  VOIDED: '환불',
  EXPIRED: '환불',
  TRANSFERRED: '가승인 취소',
  PARTIALLY_REFUNDED: '부분 환불',
  REFUNDED: '전액 환불',
  CAPTURE_DECLINED: '매입 거절',
  CARD_SAVED: '카드 등록 (방문 3일 전 가승인 예정)',
  AUTH_FAILED: '가승인 실패',
  DEPOSIT_PENDING: '결제 대기',
};

// "가승인 $100.00" / "부분 매입 ($100.00 중 $50.00)" / "매입 $100.00" / "환불" / "매입 거절".
export function depositStatusKo(status: string, depositUsd?: number, capturedUsd?: number | null): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  if (status === 'AUTHORIZED' && depositUsd) return `가승인 ${usd(depositUsd)}`;
  if (status === 'CARD_SAVED' && depositUsd) return `카드 등록 (방문 3일 전 ${usd(depositUsd)} 가승인 예정)`;
  if (status === 'CAPTURED' && capturedUsd != null) {
    return depositUsd && capturedUsd < depositUsd
      ? `부분 매입 (${usd(depositUsd)} 중 ${usd(capturedUsd)})`
      : `매입 ${usd(capturedUsd)}`;
  }
  return DEPOSIT_STATUS_KO[status] ?? status;
}

const KO_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2026-12-03" -> "Dec 3" (legacy GmailService [[reservation_date]] format): display only, storage stays YYYY-MM-DD.
export function formatDateEn(ymd: string): string {
  const [, m = 1, d = 1] = ymd.split('-').map(Number);
  return `${EN_MONTHS[m - 1]} ${d}`;
}

// "18:30" -> "6:30 PM": display only (mail {{reservation_time}}, Telegram); storage and API stay 24-hour "HH:mm".
export function formatTime12(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// "2026-12-07", "18:30" -> "2026-12-07 (월) 6:30 PM" (reservedDate is already a KST calendar date).
export function formatKoVisitDateTime(reservedDate: string, slotTime: string): string {
  return `${reservedDate} (${KO_WEEKDAYS[getKstDayOfWeek(reservedDate)]}) ${formatTime12(slotTime)}`;
}

// Branch label in reservation Telegram titles (policy 1.2, 2026.12.18): "왕비집 명동중앙점" → "중앙점",
// "왕비집 종로점" → "종로점", "한식왕비집 을지로점" → "한식 을지로점", "왕비집 시청무교점" → "시청점" (owner 2026.12.24); full name if nothing is left.
export function shortBranchName(nameKo: string): string {
  const short = nameKo.startsWith('왕비집 명동') ? nameKo.slice('왕비집 명동'.length) : nameKo.replace('왕비집', ' ');
  return short.replace(/\s+/g, ' ').trim().replace(/^시청무교점$/, '시청점') || nameKo;
}

// Output is Telegram HTML (send with parseMode 'HTML'): every interpolated value is escaped.
// Never includes privateNotes or customer manageUrl (notification-and-template-policy.md 2).
export function formatReservationTelegramText(input: TelegramReservationMessageInput): string {
  const shortBranch = shortBranchName(input.branchNameKo);
  const emoji = telegramTitleEmoji(input.title);
  const prev = input.previous;
  const changed: string[] = [];
  // Compares what the line shows (formatted, masked), so only visibly different values are marked.
  const show = (label: string, now: string, before: string | undefined, sep = ' → ') => {
    if (before === undefined || before === now) return escapeHtml(now);
    changed.push(label);
    return `<s>${escapeHtml(before || '(없음)')}</s>${sep}${escapeHtml(now || '(없음)')}`;
  };
  // Deposit only exists for deposit-sized parties (small-group tier or 9+); 'NA' means no deposit, so its line is omitted (unless it just changed).
  const depositText = (status: string, usd?: number) => (status === 'NA' ? '' : depositStatusKo(status, usd, input.capturedAmountUsd));
  const lines = [
    `${emoji} [${escapeHtml(shortBranch)}] ${escapeHtml(input.title)}`,
    `- 예약번호: ${escapeHtml(input.reservationCode)}`,
    `- 방문일: ${show('방문일', formatKoVisitDateTime(input.reservedDate, input.slotTime), prev && formatKoVisitDateTime(prev.reservedDate, prev.slotTime))}`,
    `- 이름: ${show('이름', input.guestName, prev?.guestName)}`,
    `- 인원: ${show('인원', `${input.pax}명`, prev && `${prev.pax}명`)}`,
    `- 연락처: ${show('연락처', maskPhone(input.guestPhone), prev && maskPhone(prev.guestPhone))}`,
  ];
  const deposit = depositText(input.depositStatus, input.depositAmountUsd);
  const prevDeposit = prev && depositText(prev.depositStatus, prev.depositAmountUsd);
  if (deposit || prevDeposit) lines.push(`- 예약금: ${show('예약금', deposit, prevDeposit)}`);
  if (input.promoText) lines.push(`- 프로모션: ${escapeHtml(input.promoText)}`);
  if (input.extraLine) lines.push(`- ${escapeHtml(input.extraLine)}`);
  const memo = (label: string, now?: string | null, before?: string | null) => {
    if (now || (prev && before)) lines.push(`- ${label}:\n${show(label, now ?? '', prev && (before ?? ''), '\n→ ')}`);
  };
  memo('고객메모', input.notes, prev?.notes);
  memo('관리자메모', input.internalNotes, prev?.internalNotes);
  if (changed.length) lines.splice(1, 0, `- 변경 항목: ${changed.join(', ')}`);
  const link = consoleLinkLine(input.consoleUrl ?? '');
  if (link) lines.push(`\n${link}`);
  return lines.join('\n');
}
