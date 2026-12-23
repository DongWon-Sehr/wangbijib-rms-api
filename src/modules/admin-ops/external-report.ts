// shortcut: temporary Apps Script report the console embeds in an iframe; delete with this file's route once card-payment analytics are built in.
export const CARD_PAYMENT_REPORT_URL =
  'https://script.google.com/macros/s/AKfycbz9sLR_rGEh38j2Cqm1fQEpZ_u_Jq9Fpm-0tDAyidsIA50rutC8UxJonuHOePk8NKF9/exec';

/** True when the page answers 2xx after redirects, is not a Google sign-in page, and does not forbid framing. */
export async function isEmbeddable(url: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(5000) });
    await res.body?.cancel();
    return res.ok && new URL(res.url || url).hostname !== 'accounts.google.com' && !res.headers.has('x-frame-options');
  } catch {
    return false;
  }
}
