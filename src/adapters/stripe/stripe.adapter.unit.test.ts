import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalProviderError } from '../../ports/email.port.js';
import { StripePaymentAdapter, verifyStripeSignature } from './stripe.adapter.js';

type Call = { url: string; method: string; headers: Record<string, string>; body: URLSearchParams };
let calls: Call[];
let responses: Array<[number, unknown]>;

beforeEach(() => {
  calls = [];
  responses = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit & { headers: Record<string, string> }) => {
      calls.push({ url: String(url), method: init.method!, headers: init.headers, body: new URLSearchParams(String(init.body ?? '')) });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected fetch ${url}`);
      return new Response(typeof next[1] === 'string' ? next[1] : JSON.stringify(next[1]), { status: next[0] });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const stripe = new StripePaymentAdapter('sk_test_x');

describe('StripePaymentAdapter (mocked fetch)', () => {
  it('createOrder: manual-capture card PaymentIntent in cents, idempotency key, client secret kept out of raw', async () => {
    responses.push([200, { id: 'pi_1', status: 'requires_payment_method', amount: 13050, currency: 'usd', client_secret: 'pi_1_secret_x' }]);
    const res = await stripe.createOrder({ amountUsd: 130.5, referenceId: 'WBJ-1', description: 'Deposit', requestId: 'req-1' });
    expect(res).toMatchObject({ orderId: 'pi_1', approvalUrl: null, clientSecret: 'pi_1_secret_x' });
    expect(JSON.stringify(res.raw)).not.toContain('secret');
    const [c] = calls;
    expect(c!.url).toBe('https://api.stripe.com/v1/payment_intents');
    expect(c!.headers).toMatchObject({ authorization: 'Bearer sk_test_x', 'Idempotency-Key': 'req-1' });
    expect(Object.fromEntries(c!.body)).toEqual({
      amount: '13050',
      currency: 'usd',
      capture_method: 'manual',
      'payment_method_types[]': 'card',
      description: 'Deposit',
      'metadata[reference_id]': 'WBJ-1',
    });
  });

  it('authorizeOrder: accepts only a confirmed hold and reports when it runs out', async () => {
    responses.push([200, { id: 'pi_1', status: 'requires_capture', amount: 10000, amount_capturable: 10000, currency: 'usd', client_secret: 's', latest_charge: { id: 'ch_1', payment_method_details: { card: { capture_before: 1_800_000_000 } } } }]);
    const res = await stripe.authorizeOrder({ orderId: 'pi_1', requestId: 'r' });
    expect(res).toMatchObject({ authorizationId: 'pi_1', amountUsd: 100, currency: 'USD', expiresAt: '2027-01-15T08:00:00.000Z' });
    expect(JSON.stringify(res.raw)).not.toContain('client_secret');
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/payment_intents/pi_1?expand%5B%5D=latest_charge');

    responses.push([200, { id: 'pi_2', status: 'requires_payment_method', amount: 10000, currency: 'usd' }]);
    await expect(stripe.authorizeOrder({ orderId: 'pi_2', requestId: 'r' })).rejects.toMatchObject({ httpStatus: 422, permanent: true });
  });

  it('save-only order: customer + off-session SetupIntent; authorizeOrder reports the saved card and no hold', async () => {
    responses.push([200, { id: 'cus_1' }], [200, { id: 'seti_1', status: 'requires_payment_method', client_secret: 'seti_1_secret_x' }]);
    const res = await stripe.createOrder({ amountUsd: 100, referenceId: 'WBJ-1', description: 'Deposit', requestId: 'req-1', saveCardOnly: true });
    expect(res).toMatchObject({ orderId: 'seti_1', clientSecret: 'seti_1_secret_x' });
    expect(JSON.stringify(res.raw)).not.toContain('secret');
    expect(calls.map((c) => [c.url, c.headers['Idempotency-Key']])).toEqual([
      ['https://api.stripe.com/v1/customers', 'req-1:cus'],
      ['https://api.stripe.com/v1/setup_intents', 'req-1'],
    ]);
    expect(Object.fromEntries(calls[1]!.body)).toEqual({ customer: 'cus_1', usage: 'off_session', 'payment_method_types[]': 'card', 'metadata[reference_id]': 'WBJ-1' });

    responses.push([200, { id: 'seti_1', status: 'succeeded', customer: 'cus_1', payment_method: 'pm_1', client_secret: 's' }]);
    const saved = await stripe.authorizeOrder({ orderId: 'seti_1', requestId: 'r' });
    expect(saved).toMatchObject({ authorizationId: '', amountUsd: 0, expiresAt: null, savedCard: { customerId: 'cus_1', paymentMethodId: 'pm_1' } });
    expect(JSON.stringify(saved.raw)).not.toContain('client_secret');

    responses.push([200, { id: 'seti_2', status: 'requires_payment_method', customer: 'cus_1', payment_method: null }]);
    await expect(stripe.authorizeOrder({ orderId: 'seti_2', requestId: 'r' })).rejects.toMatchObject({ httpStatus: 422, permanent: true });
  });

  it('authorizeSavedCard: off-session manual-capture hold on the saved card; a refusal is permanent', async () => {
    responses.push([200, { id: 'pi_9', status: 'requires_capture', amount: 20000, amount_capturable: 20000, currency: 'usd', client_secret: 's', latest_charge: { id: 'ch_9', payment_method_details: { card: { capture_before: 1_800_000_000 } } } }]);
    const held = await stripe.authorizeSavedCard({ customerId: 'cus_1', paymentMethodId: 'pm_1', amountUsd: 200, referenceId: 'WBJ-1', description: 'Deposit', requestId: 'savedhold:1' });
    expect(held).toMatchObject({ authorizationId: 'pi_9', amountUsd: 200, currency: 'USD', expiresAt: '2027-01-15T08:00:00.000Z' });
    expect(calls[0]!.headers['Idempotency-Key']).toBe('savedhold:1');
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({ amount: '20000', capture_method: 'manual', customer: 'cus_1', payment_method: 'pm_1', off_session: 'true', confirm: 'true' });

    // Declined, or the bank wants the cardholder present (authentication_required): both come back as 402.
    responses.push([402, { error: { type: 'card_error', code: 'authentication_required' } }]);
    await expect(stripe.authorizeSavedCard({ customerId: 'cus_1', paymentMethodId: 'pm_1', amountUsd: 200, referenceId: 'WBJ-1', description: 'Deposit', requestId: 'savedhold:2' })).rejects.toMatchObject({ httpStatus: 402, permanent: true });
  });

  it('void cancels the intent; capture returns charge id, fee and net; a card refusal is a decline', async () => {
    responses.push([200, { id: 'pi_1', status: 'canceled' }]);
    await stripe.voidAuthorization({ authorizationId: 'pi_1', requestId: 'v1' });
    expect(calls[0]).toMatchObject({ url: 'https://api.stripe.com/v1/payment_intents/pi_1/cancel', method: 'POST' });

    responses.push([200, { id: 'pi_1', status: 'succeeded', amount: 10000, amount_received: 5000, currency: 'usd', latest_charge: { id: 'ch_1', balance_transaction: { fee: 175, net: 4825, currency: 'usd' } } }]);
    const cap = await stripe.captureAuthorization({ authorizationId: 'pi_1', amountUsd: 50, finalCapture: true, requestId: 'c1' });
    expect(cap).toMatchObject({ captureId: 'ch_1', capturedAmountUsd: 50, providerFeeUsd: 1.75, netAmountUsd: 48.25, declined: false });
    expect(calls[1]!.body.get('amount_to_capture')).toBe('5000');

    responses.push([402, { error: { type: 'card_error', code: 'card_declined' } }]);
    expect(await stripe.captureAuthorization({ authorizationId: 'pi_1', amountUsd: 50, finalCapture: true, requestId: 'c2' })).toMatchObject({ declined: true, captureId: '' });
  });

  it('refund by charge id; errors keep the status, 4xx permanent except 429, non-JSON bodies included', async () => {
    responses.push([200, { id: 're_1', amount: 5000 }]);
    expect(await stripe.refundCapture({ captureId: 'ch_1', amountUsd: 50, note: 'half', requestId: 'f1' })).toMatchObject({ refundId: 're_1', refundedAmountUsd: 50, refundedFeeUsd: null });
    expect(Object.fromEntries(calls[0]!.body)).toEqual({ charge: 'ch_1', amount: '5000', 'metadata[note]': 'half' });

    for (const [status, permanent] of [[400, true], [429, false], [502, false]] as const) {
      responses.push([status, '<html>bad gateway</html>']);
      const err = await stripe.voidAuthorization({ authorizationId: 'pi_1', requestId: 'x' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExternalProviderError);
      expect(err).toMatchObject({ httpStatus: status, permanent });
    }
  });

  it('status lookups answer in the PayPal vocabulary the reconcile code compares against', async () => {
    const auth = async (pi: object) => {
      responses.push([200, pi]);
      return (await stripe.getAuthorization({ authorizationId: 'pi_1' })).status;
    };
    expect(await auth({ status: 'requires_capture' })).toBe('CREATED');
    expect(await auth({ status: 'succeeded' })).toBe('CAPTURED');
    expect(await auth({ status: 'canceled', cancellation_reason: 'requested_by_customer' })).toBe('VOIDED');
    expect(await auth({ status: 'canceled', cancellation_reason: 'automatic' })).toBe('EXPIRED');
    // API version 2025-03-31.basil renamed the reason for an authorization that ran out.
    expect(await auth({ status: 'canceled', cancellation_reason: 'expired' })).toBe('EXPIRED');
    expect(await auth({ status: 'processing' })).toBe('PENDING');

    const cap = async (ch: object) => {
      responses.push([200, ch]);
      return (await stripe.getCapture({ captureId: 'ch_1' })).status;
    };
    expect(await cap({ status: 'succeeded' })).toBe('COMPLETED');
    expect(await cap({ status: 'succeeded', amount_refunded: 100 })).toBe('PARTIALLY_REFUNDED');
    expect(await cap({ status: 'succeeded', refunded: true, amount_refunded: 200 })).toBe('REFUNDED');
    expect(await cap({ status: 'failed' })).toBe('DECLINED');
  });

  it('a balance transaction not in USD is never reported as a USD fee, on capture or lookup', async () => {
    const latest_charge = { id: 'ch_1', status: 'succeeded', balance_transaction: { fee: 6300, net: 137000, currency: 'krw' } };
    responses.push([200, { id: 'pi_1', status: 'succeeded', amount: 10000, amount_received: 10000, currency: 'usd', latest_charge }], [200, latest_charge]);
    expect(await stripe.captureAuthorization({ authorizationId: 'pi_1', amountUsd: 100, finalCapture: true, requestId: 'c' })).toMatchObject({ capturedAmountUsd: 100, providerFeeUsd: null, netAmountUsd: null });
    expect(await stripe.getCapture({ captureId: 'ch_1' })).toMatchObject({ status: 'COMPLETED', providerFeeUsd: null, netAmountUsd: null });
  });

  it('getCapture: fee, net and the refunded total; the released rest of a partial capture is not a refund', async () => {
    const bt = { amount: 5000, fee: 250, net: 4750, currency: 'usd' };
    responses.push([200, { status: 'succeeded', amount_captured: 5000, amount_refunded: 2000, balance_transaction: bt }]);
    expect(await stripe.getCapture({ captureId: 'ch_1' })).toEqual({ status: 'PARTIALLY_REFUNDED', refundedAmountUsd: 20, providerFeeUsd: 2.5, netAmountUsd: 47.5 });
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/charges/ch_1?expand%5B%5D=balance_transaction');
    // Before API version 2025-03-31.basil: $100 held, $50 captured.
    responses.push([200, { status: 'succeeded', amount_captured: 5000, amount_refunded: 5000, balance_transaction: { ...bt, amount: 10000 } }]);
    expect(await stripe.getCapture({ captureId: 'ch_1' })).toMatchObject({ status: 'COMPLETED', refundedAmountUsd: 0 });
  });

  it('getCapture of a partial capture without a usable balance transaction: never guesses a refund', async () => {
    // $100 held, $50 captured.
    const get = (over: object) => {
      responses.push([200, { status: 'succeeded', amount: 10000, amount_captured: 5000, amount_refunded: 0, balance_transaction: null, ...over }]);
      return stripe.getCapture({ captureId: 'ch_1' });
    };
    // Old versions report the released $50 like this, new ones a full refund with `refunded: true`.
    await expect(get({ amount_refunded: 5000 })).rejects.toMatchObject({ permanent: false });
    await expect(get({ amount_refunded: 5000, balance_transaction: 'txn_1' })).rejects.toThrow('not known yet');
    await expect(get({ amount_refunded: 7000, balance_transaction: { amount: 70000, fee: 1, net: 1, currency: 'krw' } })).rejects.toThrow('not known yet');
    expect(await get({})).toMatchObject({ status: 'COMPLETED', refundedAmountUsd: 0 });
    // Less than the released rest: only new versions, a real refund.
    expect(await get({ amount_refunded: 2000 })).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedAmountUsd: 20 });
    expect(await get({ amount_refunded: 5000, refunded: true })).toMatchObject({ status: 'REFUNDED', refundedAmountUsd: 50 });
    expect(await get({ amount_refunded: 10000, refunded: true })).toMatchObject({ status: 'REFUNDED', refundedAmountUsd: 50 });
    // A full capture is never ambiguous.
    expect(await get({ amount_captured: 10000, amount_refunded: 4000 })).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedAmountUsd: 40 });
  });
});

describe('verifyStripeSignature', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1"}';
  const now = 1_800_000_000_000;
  const sign = (t: number, b = body, s = secret) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.${b}`).digest('hex')}`;

  it('accepts a fresh, correctly signed body and nothing else', async () => {
    const t = now / 1000;
    expect(verifyStripeSignature(body, sign(t), secret, now)).toBe(true);
    expect(verifyStripeSignature(body, `t=${t},v1=${'0'.repeat(64)},${sign(t).split(',')[1]}`, secret, now)).toBe(true); // rotated secrets
    expect(verifyStripeSignature(`${body} `, sign(t), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, sign(t, body, 'other'), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, sign(t - 301), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, 'v1=abc', secret, now)).toBe(false);
    expect(verifyStripeSignature(body, '', secret, now)).toBe(false);
    expect(await stripe.verifyWebhookSignature()).toBe(false);
  });
});
