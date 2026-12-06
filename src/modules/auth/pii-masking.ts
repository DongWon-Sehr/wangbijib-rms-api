import { parsePhoneNumberFromString } from 'libphonenumber-js';

// PII masking helpers for restricted/audit display (security-rbac-and-privacy-policy.md 4.2).
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, local.length - visible.length))}@${domain}`;
}

export function maskPhone(phone: string): string {
  if (!phone) return '';
  if (phone.length <= 6) return '***';
  const parsed = parsePhoneNumberFromString(phone);
  const prefix = parsed?.countryCallingCode ? `+${parsed.countryCallingCode}` : phone.slice(0, 4);
  const middleLen = Math.max(3, phone.length - prefix.length - 4);
  return `${prefix}${'*'.repeat(middleLen)}${phone.slice(-4)}`;
}

export function maskGuestName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/\s+/)
    .map((part) => (part.length <= 1 ? '*' : `${part[0]}${'*'.repeat(part.length - 1)}`))
    .join(' ');
}
