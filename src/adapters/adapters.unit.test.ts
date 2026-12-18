import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../config/env.js';
import { fixtureEnvSource } from '../config/fixture-env.js';
import { providerErrorText } from '../modules/notifications/outbox.js';
import { ExternalProviderError } from '../ports/email.port.js';
import { BrevoEmailAdapter, DevGuardEmailAdapter, FakeEmailAdapter } from './email/brevo.adapter.js';
import { createAdapters } from './index.js';
import { FakePaymentAdapter, PayPalPaymentAdapter } from './paypal/paypal.adapter.js';
import { StripePaymentAdapter } from './stripe/stripe.adapter.js';
import { AuthorizationNotHeldError } from '../ports/payment.port.js';
import { DevGuardTelegramAdapter, FakeTelegramAdapter, TelegramBotAdapter } from './telegram/telegram.adapter.js';

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };
let calls: Call[];
let responses: Array<() => Response>;

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const text = (status: number, body: string) => () => new Response(body, { status });

beforeEach(() => {
  calls = [];
  responses = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: Call['init']) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected fetch ${url}`);
      return next();
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const body = (i: number) => JSON.parse(String(calls[i]!.init.body)) as Record<string, unknown>;

async function providerError(p: Promise<unknown>): Promise<ExternalProviderError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ExternalProviderError);
  return err as ExternalProviderError;
}

// payment-and-deposit-policy.md (PayPal Orders v2: AUTHORIZE intent, NO_SHIPPING, PayPal-Request-Id idempotency, 4xx permanent).
describe('PayPalPaymentAdapter (mocked fetch)', () => {
  const token = json(200, { access_token: 'AT', expires_in: 3600 });

  it('uses sandbox vs live base URLs and caches the OAuth token', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(token, json(201, { id: 'O1', links: [] }), json(201, { id: 'O2', links: [] }));
    await pp.createOrder({ amountUsd: 100, referenceId: 'r', description: 'd', requestId: 'q1' });
    await pp.createOrder({ amountUsd: 100, referenceId: 'r', description: 'd', requestId: 'q2' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://api-m.sandbox.paypal.com/v1/oauth2/token',
      'https://api-m.sandbox.paypal.com/v2/checkout/orders',
      'https://api-m.sandbox.paypal.com/v2/checkout/orders',
    ]);
    expect(calls[0]!.init.headers.authorization).toBe(`Basic ${Buffer.from('cid:secret').toString('base64')}`);
    expect(calls[0]!.init.body).toBe('grant_type=client_credentials');

    const live = new PayPalPaymentAdapter('live', 'cid', 'secret');
    responses.push(token, json(201, { id: 'O3' }));
    await live.createOrder({ amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q3' });
    expect(calls[3]!.url).toBe('https://api-m.paypal.com/v1/oauth2/token');
  });

  it('createOrder: AUTHORIZE intent, NO_SHIPPING, USD 2-decimals, PayPal-Request-Id, approve link', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(
      token,
      json(201, {
        id: 'ORDER-1',
        links: [
          { rel: 'self', href: 'https://x/self' },
          { rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1' },
        ],
      }),
    );
    const res = await pp.createOrder({
      amountUsd: 150,
      referenceId: 'WBJ-ABC123',
      description: 'Deposit',
      requestId: 'req-1',
      payerCountryCode: 'US',
    });
    expect(res.orderId).toBe('ORDER-1');
    expect(res.approvalUrl).toBe('https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1');
    const sent = body(1);
    expect(sent.intent).toBe('AUTHORIZE');
    expect(sent.application_context).toEqual({ shipping_preference: 'NO_SHIPPING' });
    expect(sent.purchase_units).toEqual([
      { reference_id: 'WBJ-ABC123', description: 'Deposit', amount: { currency_code: 'USD', value: '150.00' } },
    ]);
    expect(calls[1]!.init.headers['PayPal-Request-Id']).toBe('req-1');
    expect(calls[1]!.init.headers.authorization).toBe('Bearer AT');
    // The guest's phone country preselects the card form's billing country; 'UNKNOWN' is left to PayPal.
    expect(sent.payer).toEqual({ address: { country_code: 'US' } });
    responses.push(json(201, { id: 'ORDER-2' }));
    await pp.createOrder({ amountUsd: 150, referenceId: 'r', description: 'd', requestId: 'req-2', payerCountryCode: 'UNKNOWN' });
    expect(body(2).payer).toBeUndefined();
  });

  it('authorizeOrder maps the first authorization and rejects a response without one', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(
      token,
      json(201, {
        purchase_units: [
          { payments: { authorizations: [{ id: 'AUTH-1', amount: { value: '150.00', currency_code: 'USD' }, expiration_time: '2027-01-20T00:00:00Z' }] } },
        ],
      }),
    );
    const res = await pp.authorizeOrder({ orderId: 'ORDER/1', requestId: 'auth:1' });
    expect(res).toMatchObject({ authorizationId: 'AUTH-1', amountUsd: 150, currency: 'USD', expiresAt: '2027-01-20T00:00:00Z' });
    expect(calls[1]!.url).toBe('https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER%2F1/authorize');

    responses.push(json(201, { purchase_units: [{}] }));
    const err = await providerError(pp.authorizeOrder({ orderId: 'O', requestId: 'r' }));
    expect(err.permanent).toBe(false);

    // PENDING (PayPal review) is no hold: the reservation must not be confirmed on it.
    responses.push(
      json(201, {
        purchase_units: [{ payments: { authorizations: [{ id: 'AUTH-P', status: 'PENDING', amount: { value: '100.00', currency_code: 'USD' } }] } }],
      }),
    );
    const pending = await pp.authorizeOrder({ orderId: 'O2', requestId: 'r2' }).catch((e: unknown) => e);
    expect(pending).toBeInstanceOf(AuthorizationNotHeldError);
    expect(pending).toMatchObject({ authorizationId: 'AUTH-P', status: 'PENDING', permanent: true });
  });

  it('every PayPal, Stripe and Brevo call carries a timeout signal; the abort is not a permanent provider error', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(token, json(201, { id: 'O1', links: [] }));
    await pp.createOrder({ amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q' });
    const stripe = new StripePaymentAdapter('sk_test_x');
    responses.push(json(200, {}));
    await stripe.checkConnection();
    const brevo = new BrevoEmailAdapter('KEY', 'a@b.com', 'r@b.com');
    responses.push(json(201, {}));
    await brevo.sendEmail({ to: 'x@y.z', subject: 's', html: 'h' });
    expect(calls).toHaveLength(4);
    for (const c of calls) expect(c.init.signal).toBeInstanceOf(AbortSignal);

    responses.push(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const timeout = await brevo.sendEmail({ to: 'x@y.z', subject: 's', html: 'h' }).catch((e: unknown) => e);
    // The outbox retries anything that is not a permanent ExternalProviderError.
    expect(timeout).not.toBeInstanceOf(ExternalProviderError);
  });

  it('voidAuthorization handles 204 No Content', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(token, () => new Response(null, { status: 204 }));
    await expect(pp.voidAuthorization({ authorizationId: 'AUTH-1', requestId: 'void:1' })).resolves.toBeUndefined();
    expect(calls[1]!.url).toBe('https://api-m.sandbox.paypal.com/v2/payments/authorizations/AUTH-1/void');
    expect(calls[1]!.init.method).toBe('POST');
    expect(calls[1]!.init.headers['PayPal-Request-Id']).toBe('void:1');
  });

  it('captureAuthorization sends amount + final_capture and maps fee/net/DECLINED', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(
      token,
      json(201, {
        id: 'CAP-1',
        status: 'COMPLETED',
        amount: { value: '75.00' },
        seller_receivable_breakdown: { paypal_fee: { value: '3.60' }, net_amount: { value: '71.40' } },
      }),
    );
    const res = await pp.captureAuthorization({ authorizationId: 'AUTH-1', amountUsd: 75, finalCapture: true, requestId: 'cap:1' });
    expect(body(1)).toEqual({ amount: { currency_code: 'USD', value: '75.00' }, final_capture: true });
    expect(calls[1]!.init.headers.prefer).toBe('return=representation');
    expect(res).toMatchObject({ captureId: 'CAP-1', capturedAmountUsd: 75, providerFeeUsd: 3.6, netAmountUsd: 71.4, declined: false });

    responses.push(json(201, { id: 'CAP-2', status: 'DECLINED' }));
    const declined = await pp.captureAuthorization({ authorizationId: 'A', amountUsd: 10, finalCapture: true, requestId: 'c2' });
    expect(declined).toMatchObject({ declined: true, capturedAmountUsd: 10, providerFeeUsd: null, netAmountUsd: null });
  });

  it('refundCapture sends amount and truncates note_to_payer to 255 chars', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(
      token,
      json(201, { id: 'REF-1', amount: { value: '37.50' }, seller_payable_breakdown: { paypal_fee: { value: '1.65' } } }),
    );
    const res = await pp.refundCapture({ captureId: 'CAP-1', amountUsd: 37.5, note: 'x'.repeat(300), requestId: 'refund:1' });
    expect(calls[1]!.url).toBe('https://api-m.sandbox.paypal.com/v2/payments/captures/CAP-1/refund');
    const sent = body(1);
    expect(sent.amount).toEqual({ currency_code: 'USD', value: '37.50' });
    expect((sent.note_to_payer as string).length).toBe(255);
    expect(calls[1]!.init.headers.prefer).toBe('return=representation');
    expect(res).toMatchObject({ refundId: 'REF-1', refundedAmountUsd: 37.5, refundedFeeUsd: 1.65 });

    responses.push(json(201, { id: 'REF-2', amount: { value: '10.00' } }));
    expect((await pp.refundCapture({ captureId: 'C', amountUsd: 10, requestId: 'r2' })).refundedFeeUsd).toBeNull();
  });

  it('error mapping: 4xx permanent (except 429), 5xx/429 transient, OAuth failure transient', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(token, json(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'AUTHORIZATION_VOIDED' }] }));
    const e422 = await providerError(pp.voidAuthorization({ authorizationId: 'A', requestId: 'r' }));
    expect(e422).toMatchObject({ httpStatus: 422, permanent: true });
    expect(e422.message).toContain('AUTHORIZATION_VOIDED');

    responses.push(json(429, { name: 'RATE_LIMIT_REACHED' }));
    expect(await providerError(pp.voidAuthorization({ authorizationId: 'A', requestId: 'r' }))).toMatchObject({ httpStatus: 429, permanent: false });

    responses.push(text(503, ''));
    expect(await providerError(pp.voidAuthorization({ authorizationId: 'A', requestId: 'r' }))).toMatchObject({ httpStatus: 503, permanent: false });

    const fresh = new PayPalPaymentAdapter('sandbox', 'bad', 'creds');
    responses.push(text(401, 'invalid_client'));
    expect(await providerError(fresh.voidAuthorization({ authorizationId: 'A', requestId: 'r' }))).toMatchObject({ httpStatus: 401, permanent: false });
  });

  // Non-JSON error bodies (gateway HTML 502, plain-text 4xx) keep HTTP status and the 4xx-permanent → DEAD rule.
  it('non-JSON error bodies still map to ExternalProviderError with status/permanence', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    responses.push(token, text(400, '<html>Bad Request</html>'));
    expect(await providerError(pp.voidAuthorization({ authorizationId: 'A', requestId: 'r' }))).toMatchObject({ httpStatus: 400, permanent: true });
    responses.push(text(502, '<html>Bad Gateway</html>'));
    expect(await providerError(pp.voidAuthorization({ authorizationId: 'A', requestId: 'r' }))).toMatchObject({ httpStatus: 502, permanent: false });
  });

  it('verifyWebhookSignature forwards PayPal transmission headers and requires SUCCESS', async () => {
    const pp = new PayPalPaymentAdapter('sandbox', 'cid', 'secret');
    const headers = {
      'paypal-auth-algo': 'SHA256withRSA',
      'paypal-cert-url': 'https://api.paypal.com/cert',
      'paypal-transmission-id': ['tid', 'dup'],
      'paypal-transmission-sig': 'sig',
      'paypal-transmission-time': '2026-12-24T00:00:00Z',
    };
    responses.push(token, json(200, { verification_status: 'SUCCESS' }));
    expect(await pp.verifyWebhookSignature({ headers, body: { id: 'WH-1' }, webhookId: 'WHID' })).toBe(true);
    expect(body(1)).toMatchObject({ auth_algo: 'SHA256withRSA', transmission_id: 'tid', webhook_id: 'WHID', webhook_event: { id: 'WH-1' } });
    responses.push(json(200, { verification_status: 'FAILURE' }));
    expect(await pp.verifyWebhookSignature({ headers, body: {}, webhookId: 'WHID' })).toBe(false);
  });
});

// notification-and-template-policy.md 6 (Brevo transactional email).
describe('FakePaymentAdapter', () => {
  it('does not reuse provider IDs across instances (API restart)', async () => {
    const input = { amountUsd: 100, referenceId: 'r', description: 'd', requestId: 'q' };
    const a = await new FakePaymentAdapter().createOrder(input);
    const b = await new FakePaymentAdapter().createOrder(input);
    expect(a.orderId).not.toBe(b.orderId);
  });
});

describe('BrevoEmailAdapter (mocked fetch)', () => {
  it('posts sender (parsed "Name <email>"), replyTo, recipient, html and tags with the api-key header', async () => {
    const brevo = new BrevoEmailAdapter('KEY', '"Wangbijib" <noreply@wangbijib.com>', 'reply@wangbijib.com');
    responses.push(json(201, { messageId: '<msg-1@brevo>' }));
    const res = await brevo.sendEmail({ to: 'guest@example.com', subject: 'S', html: '<p>H</p>', tags: ['BOOKING_CONFIRMED'] });
    expect(res).toEqual({ provider: 'brevo', providerMessageId: '<msg-1@brevo>' });
    expect(calls[0]!.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(calls[0]!.init.headers['api-key']).toBe('KEY');
    expect(body(0)).toEqual({
      sender: { name: 'Wangbijib', email: 'noreply@wangbijib.com' },
      replyTo: { email: 'reply@wangbijib.com' },
      to: [{ email: 'guest@example.com' }],
      subject: 'S',
      htmlContent: '<p>H</p>',
      tags: ['BOOKING_CONFIRMED'],
    });
  });

  it('plain sender address, omits empty tags, tolerates a non-JSON success body', async () => {
    const brevo = new BrevoEmailAdapter('KEY', 'noreply@wangbijib.com', 'r@w.com');
    responses.push(text(201, 'ok'));
    const res = await brevo.sendEmail({ to: 'g@example.com', subject: 'S', html: 'H', tags: [] });
    expect(res.providerMessageId).toBeNull();
    expect(body(0).sender).toEqual({ email: 'noreply@wangbijib.com' });
    expect(body(0)).not.toHaveProperty('tags');
  });

  it('maps 4xx to permanent and 5xx/429 to transient ExternalProviderError', async () => {
    const brevo = new BrevoEmailAdapter('KEY', 'a@b.com', 'r@b.com');
    responses.push(text(400, '{"code":"invalid_parameter"}'), text(429, ''), text(502, 'bad gateway'));
    expect(await providerError(brevo.sendEmail({ to: 'x', subject: 's', html: 'h' }))).toMatchObject({ httpStatus: 400, permanent: true });
    expect(await providerError(brevo.sendEmail({ to: 'x', subject: 's', html: 'h' }))).toMatchObject({ httpStatus: 429, permanent: false });
    const e502 = await providerError(brevo.sendEmail({ to: 'x', subject: 's', html: 'h' }));
    expect(e502).toMatchObject({ httpStatus: 502, permanent: false });
    expect(e502.message).toContain('bad gateway');
  });
});

// notification-and-template-policy.md (예약 텔레그램 메시지 포맷: parse_mode=HTML).
describe('TelegramBotAdapter (mocked fetch)', () => {
  it('sends chat_id/text with parse_mode only when requested and disables link previews', async () => {
    const tg = new TelegramBotAdapter('123:ABC');
    responses.push(json(200, { ok: true, result: { message_id: 42 } }), json(200, { ok: true, result: {} }));
    expect(await tg.sendMessage({ chatId: '-100', text: '<b>hi</b>', parseMode: 'HTML' })).toEqual({ messageId: '42' });
    expect(calls[0]!.url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
    expect(body(0)).toEqual({ chat_id: '-100', text: '<b>hi</b>', parse_mode: 'HTML', disable_web_page_preview: true });

    expect(await tg.sendMessage({ chatId: '-100', text: 'plain' })).toEqual({ messageId: null });
    expect(body(1)).not.toHaveProperty('parse_mode');
  });

  it('maps 403 (bot kicked) to permanent, 429/5xx to transient', async () => {
    const tg = new TelegramBotAdapter('t');
    responses.push(json(403, { ok: false, description: 'Forbidden: bot was kicked' }), json(429, { ok: false }), text(500, ''));
    const e403 = await providerError(tg.sendMessage({ chatId: '1', text: 'x' }));
    expect(e403).toMatchObject({ httpStatus: 403, permanent: true });
    expect(e403.message).toContain('bot was kicked');
    expect(await providerError(tg.sendMessage({ chatId: '1', text: 'x' }))).toMatchObject({ permanent: false });
    expect(await providerError(tg.sendMessage({ chatId: '1', text: 'x' }))).toMatchObject({ permanent: false });
  });

  // Node fetch's connect failure: TypeError('fetch failed') whose cause carries the code.
  const fetchFailed = (code: string) => () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code }) });
  };

  it('retries once at once on a connect failure (ETIMEDOUT) and sends with a request timeout', async () => {
    const tg = new TelegramBotAdapter('t', 0);
    responses.push(fetchFailed('ETIMEDOUT'), json(200, { ok: true, result: { message_id: 7 } }));
    expect(await tg.sendMessage({ chatId: '1', text: 'x' })).toEqual({ messageId: '7' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a second connect failure surfaces with its cause; a non-connect error is not retried', async () => {
    const tg = new TelegramBotAdapter('t', 0);
    responses.push(fetchFailed('UND_ERR_CONNECT_TIMEOUT'), fetchFailed('UND_ERR_CONNECT_TIMEOUT'));
    const err = await tg.sendMessage({ chatId: '1', text: 'x' }).catch((e: unknown) => e);
    expect(providerErrorText(err)).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)');
    expect(calls).toHaveLength(2);

    // ECONNRESET may come after the request reached Telegram: a resend could duplicate the message.
    responses.push(fetchFailed('ECONNRESET'));
    await expect(tg.sendMessage({ chatId: '1', text: 'x' })).rejects.toThrow('fetch failed');
    expect(calls).toHaveLength(3);
  });
});

// notification-and-template-policy.md 6 / infrastructure.md "비운영 가드레일".
describe('DevGuard adapters and createAdapters wiring', () => {
  it('DevGuardTelegramAdapter redirects every target to TELEGRAM_CHAT_ID_TEST with a single [DEV] prefix', async () => {
    const inner = new FakeTelegramAdapter();
    const guard = new DevGuardTelegramAdapter(inner, '-100TEST');
    await guard.sendMessage({ chatId: '-100PROD_HQ', text: '[DEV] already', parseMode: 'HTML' });
    await guard.sendMessage({ chatId: '-100PROD_BRANCH', text: 'msg' });
    expect(inner.sent).toEqual([
      { chatId: '-100TEST', text: '[DEV] already', parseMode: 'HTML' },
      { chatId: '-100TEST', text: '[DEV] msg' },
    ]);
  });

  it('DevGuardTelegramAdapter uses a [LOCAL] prefix for a local API, applied once', async () => {
    const inner = new FakeTelegramAdapter();
    const guard = new DevGuardTelegramAdapter(inner, '-100TEST', '[LOCAL]');
    await guard.sendMessage({ chatId: '-100PROD_HQ', text: '[LOCAL] already' });
    await guard.sendMessage({ chatId: '-100PROD_BRANCH', text: 'msg' });
    expect(inner.sent).toEqual([
      { chatId: '-100TEST', text: '[LOCAL] already' },
      { chatId: '-100TEST', text: '[LOCAL] msg' },
    ]);
  });

  it('DevGuardTelegramAdapter without a bot token skips (no throw)', async () => {
    expect(await new DevGuardTelegramAdapter(null, '-100TEST').sendMessage({ chatId: '1', text: 'x' })).toEqual({
      messageId: null,
      skipped: true,
    });
  });

  // infrastructure.md "비운영 가드레일" / notification-and-template-policy.md 6: with TELEGRAM_CHAT_ID_TEST unset,
  // non-prod skips instead of falling back to the real branch/HQ chat.
  it('DevGuardTelegramAdapter without TELEGRAM_CHAT_ID_TEST never sends to the original chat', async () => {
    const inner = new FakeTelegramAdapter();
    for (const testChat of [undefined, '']) {
      const res = await new DevGuardTelegramAdapter(inner, testChat).sendMessage({ chatId: '-100PROD_HQ', text: 'x' });
      expect(res.skipped).toBe(true);
    }
    expect(inner.sent).toHaveLength(0);
  });

  it('DevGuardEmailAdapter: dry-run or missing key never calls the provider; otherwise prefixes [DEV] once', async () => {
    const inner = new FakeEmailAdapter();
    expect((await new DevGuardEmailAdapter(inner, true).sendEmail({ to: 'a@b.c', subject: 'S', html: 'h' })).dryRun).toBe(true);
    expect((await new DevGuardEmailAdapter(null, false).sendEmail({ to: 'a@b.c', subject: 'S', html: 'h' })).dryRun).toBe(true);
    expect(inner.sent).toHaveLength(0);
    await new DevGuardEmailAdapter(inner, false).sendEmail({ to: 'a@b.c', subject: '[DEV] S', html: 'h' });
    expect(inner.sent[0]!.subject).toBe('[DEV] S');
  });

  const env = (over: Record<string, string>) => loadEnv({ ...fixtureEnvSource, ...over });

  it('createAdapters: non-prod always wraps email/telegram in DevGuard, prod uses the raw providers', () => {
    const local = createAdapters(env({ EMAIL_API_KEY: 'k', TELEGRAM_BOT_TOKEN: 't' }));
    expect(local.email).toBeInstanceOf(DevGuardEmailAdapter);
    expect(local.telegram).toBeInstanceOf(DevGuardTelegramAdapter);
    const dev = createAdapters(env({ APP_ENV: 'dev', EMAIL_API_KEY: 'k', TELEGRAM_BOT_TOKEN: 't', TURNSTILE_SECRET_KEY: 's' }));
    expect(dev.email).toBeInstanceOf(DevGuardEmailAdapter);
    expect(dev.telegram).toBeInstanceOf(DevGuardTelegramAdapter);
  });

  it('createAdapters: PayPal needs both client id and secret (else the fake); Stripe is configured only with its secret key', async () => {
    const order = { amountUsd: 1, referenceId: 'r', description: 'd', requestId: 'q' };
    // No PayPal keys: the fake answers without any network call (fetch is stubbed to throw).
    expect((await createAdapters(env({})).payment.createOrder(order)).orderId).toContain('FAKE-ORDER');
    expect((await createAdapters(env({ PAYPAL_CLIENT_ID: 'id' })).payment.createOrder(order)).orderId).toContain('FAKE-ORDER');
    responses.push(json(200, { access_token: 'AT', expires_in: 3600 }), json(201, { id: 'O1' }));
    await createAdapters(env({ PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 's' })).payment.createOrder(order);
    expect(calls[0]!.url).toContain('paypal.com/v1/oauth2/token');

    expect(Object.keys(createAdapters(env({})).paymentChecks!)).toEqual(['paypal']);
    await expect(createAdapters(env({})).payment.createOrder({ ...order, provider: 'stripe' })).rejects.toThrow('Stripe is not configured');
    const withStripe = createAdapters(env({ STRIPE_SECRET_KEY: 'sk_test_x' }));
    responses.push(json(200, { object: 'balance' }));
    await withStripe.paymentChecks!.stripe!();
    expect(calls.at(-1)!.url).toBe('https://api.stripe.com/v1/balance');
  });
});
