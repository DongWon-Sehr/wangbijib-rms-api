// 15 canonical email domains for Damerau-Levenshtein typo suggestion (notification-and-template-policy.md 5.1).
const CANONICAL_DOMAINS = [
  'gmail.com',
  'icloud.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'me.com',
  'yahoo.co.jp',
  'yahoo.com.tw',
  'qq.com',
  '163.com',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'protonmail.com',
] as const;

export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = val;
    }
  }
  return dp[m]![n]!;
}

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });

function isCountryCode(code: string): boolean {
  try {
    const name = REGION_NAMES.of(code.toUpperCase());
    return !!name && name !== code.toUpperCase() && name !== 'Unknown Region';
  } catch {
    return false;
  }
}

// yahoo.com.hk vs yahoo.com.tw: same domain under another real country code is not a typo.
function isOtherCountryVariant(domain: string, canonical: string): boolean {
  const a = domain.split('.');
  const b = canonical.split('.');
  const lastA = a.pop()!;
  const lastB = b.pop()!;
  return (
    a.join('.') === b.join('.') && lastA.length === 2 && lastB.length === 2 && isCountryCode(lastA)
  );
}

export function suggestEmailCorrection(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!domain) return null;

  for (const canonical of CANONICAL_DOMAINS) {
    if (domain === canonical) return null;
  }

  let best: { domain: string; dist: number } | null = null;
  for (const canonical of CANONICAL_DOMAINS) {
    if (isOtherCountryVariant(domain, canonical)) continue;
    const dist = damerauLevenshtein(domain, canonical);
    if (dist <= 2 && (!best || dist < best.dist)) {
      best = { domain: canonical, dist };
    }
  }
  return best ? `${local}@${best.domain}` : null;
}
