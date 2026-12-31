import { createHmac, timingSafeEqual } from 'node:crypto';
import { ExternalProviderError, PROVIDER_TIMEOUT_MS } from '../../ports/email.port.js';
import type {
  AuthorizeOrderResult,
  CaptureAuthorizationResult,
  CreateOrderResult,
  PaymentProviderPort,
  RefundCaptureResult,
} from '../../ports/payment.port.js';

type Params = Record<string, string | number | undefined>;
type Charge = {
  id: string;
  status?: string;
  refunded?: boolean;
  amount?: number;
  amount_captured?: number;
  amount_refunded?: number;
  payment_method_details?: { card?: { capture_before?: number; brand?: string; last4?: string } };
  balance_transaction?: { amount?: number; fee?: number; net?: number; currency?: string } | string | null;
};
const masked = (card?: { brand?: string; last4?: string }) =>
  card?.brand && card.last4 ? { card: { brand: card.brand.toUpperCase(), last4: card.last4 } } : {};
type Intent = {
  id: string;
  status: string;
  amount: number;
  amount_capturable?: number;
  amount_received?: number;
  currency: string;
  client_secret?: string;
  cancellation_reason?: string | null;
  latest_charge?: Charge | string | null;
};

const cents = (usd: number) => Math.round(usd * 100);
const usd = (c: number) => c / 100;

/** The charge's balance transaction, only when it settled in USD: any other currency must not be stored as dollars. */
const usdBalance = (charge: Charge) => {
  const bt = typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
  return bt?.currency === 'usd' ? bt : null;
};
const feeAndNet = (charge: Charge) => {
  const bt = usdBalance(charge);
  return { providerFeeUsd: bt?.fee != null ? usd(bt.fee) : null, netAmountUsd: bt?.net != null ? usd(bt.net) : null };
};

/**
 * Stripe card hold on the same port as PayPal. One PaymentIntent (`capture_method=manual`) plays three port roles:
 * order id = authorization id = the PaymentIntent id; capture id = its charge id.
 * A booking made before the hold window saves the card instead (SetupIntent `seti_…` as the order id) and
 * `authorizeSavedCard` places the hold later with an off-session PaymentIntent.
 * Status lookups answer in the port's PayPal vocabulary so the reconcile code needs no provider branch.
 * Webhooks are verified in the Stripe webhook route (`verifyStripeSignature`), which keeps the raw body.
 */
/** Stripe cancelled the uncaptured hold itself: 'automatic' before API version 2025-03-31.basil, 'expired' from it on. */
export const isStripeHoldExpired = (reason: string | null | undefined): boolean => reason === 'automatic' || reason === 'expired';

export class StripePaymentAdapter implements PaymentProviderPort {
  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.stripe.com',
  ) {}

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params = {}, requestId?: string): Promise<T> {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) form.append(k, String(v));
    const query = method === 'GET' && form.size ? `?${form}` : '';
    const res = await fetch(`${this.baseUrl}${path}${query}`, {
      method,
      headers: {
        authorization: `Bearer ${this.secretKey}`,
        ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(requestId ? { 'Idempotency-Key': requestId } : {}),
      },
      ...(method === 'POST' ? { body: form.toString() } : {}),
      // Transient on timeout (retried); the Idempotency-Key keeps a retried POST from running twice.
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    const text = await res.text();
    // Status first, like the PayPal adapter: non-JSON gateway errors keep the HTTP status and 4xx permanence.
    if (!res.ok) {
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw new ExternalProviderError(`Stripe ${method} ${path} failed (${res.status}): ${text}`, res.status, permanent);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Read-only access for scripts (import-legacy-charges.ts). */
  get<T>(path: string, params: Params = {}): Promise<T> {
    return this.call<T>('GET', path, params);
  }

  /** Console connection check: any authenticated read proves the secret key works. */
  async checkConnection(): Promise<void> {
    await this.call('GET', '/v1/balance');
  }

  private intent(id: string, expandCharge = false): Promise<Intent> {
    return this.call<Intent>('GET', `/v1/payment_intents/${encodeURIComponent(id)}`, expandCharge ? { 'expand[]': 'latest_charge' } : {});
  }

  async createOrder(input: {
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
    payerCountryCode?: string;
    saveCardOnly?: boolean;
  }): Promise<CreateOrderResult> {
    if (input.saveCardOnly) {
      // A saved card can only be charged later through a customer.
      const customer = await this.call<{ id: string }>(
        'POST',
        '/v1/customers',
        { 'metadata[reference_id]': input.referenceId },
        `${input.requestId}:cus`,
      );
      const { client_secret: secret, ...setup } = await this.call<{ id: string; client_secret?: string }>(
        'POST',
        '/v1/setup_intents',
        {
          customer: customer.id,
          usage: 'off_session',
          'payment_method_types[]': 'card',
          'metadata[reference_id]': input.referenceId,
        },
        input.requestId,
      );
      return { orderId: setup.id, approvalUrl: null, ...(secret ? { clientSecret: secret } : {}), raw: setup };
    }
    const { client_secret, ...data } = await this.call<Intent>(
      'POST',
      '/v1/payment_intents',
      {
        amount: cents(input.amountUsd),
        currency: 'usd',
        capture_method: 'manual',
        'payment_method_types[]': 'card',
        description: input.description,
        'metadata[reference_id]': input.referenceId,
      },
      input.requestId,
    );
    // The client secret goes to the browser only; it is kept out of `raw`, which is stored.
    return { orderId: data.id, approvalUrl: null, ...(client_secret ? { clientSecret: client_secret } : {}), raw: data };
  }

  /** The browser confirms the card with Stripe.js; this only checks that the hold really exists. */
  async authorizeOrder(input: { orderId: string; requestId: string }): Promise<AuthorizeOrderResult> {
    if (input.orderId.startsWith('seti_')) {
      const { client_secret: _s, ...setup } = await this.call<{
        id: string;
        status: string;
        client_secret?: string;
        customer?: string | null;
        payment_method?: string | null;
      }>('GET', `/v1/setup_intents/${encodeURIComponent(input.orderId)}`);
      if (setup.status !== 'succeeded' || !setup.customer || !setup.payment_method) {
        throw new ExternalProviderError(`Stripe SetupIntent ${setup.id} is ${setup.status}, card not saved`, 422, true);
      }
      // Only for the masked card shown to staff: a key that may not read payment methods must not fail the booking
      // (the hold fills it in later from the charge).
      const pm = await this.call<{ card?: { brand?: string; last4?: string } }>(
        'GET',
        `/v1/payment_methods/${encodeURIComponent(setup.payment_method)}`,
      ).catch(() => null);
      return {
        authorizationId: '',
        amountUsd: 0,
        currency: 'USD',
        expiresAt: null,
        savedCard: { customerId: setup.customer, paymentMethodId: setup.payment_method },
        ...masked(pm?.card),
        raw: setup,
      };
    }
    const { client_secret: _secret, ...data } = await this.intent(input.orderId, true);
    return this.held(data);
  }

  /** Off-session hold on the saved card. A declined card or one that wants the guest present answers 402. */
  async authorizeSavedCard(input: {
    customerId: string;
    paymentMethodId: string;
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
  }): Promise<AuthorizeOrderResult> {
    const { client_secret: _secret, ...data } = await this.call<Intent>(
      'POST',
      '/v1/payment_intents',
      {
        amount: cents(input.amountUsd),
        currency: 'usd',
        capture_method: 'manual',
        'payment_method_types[]': 'card',
        customer: input.customerId,
        payment_method: input.paymentMethodId,
        off_session: 'true',
        confirm: 'true',
        description: input.description,
        'metadata[reference_id]': input.referenceId,
        'expand[]': 'latest_charge',
      },
      input.requestId,
    );
    return this.held(data);
  }

  private held(data: Intent): AuthorizeOrderResult {
    if (data.status !== 'requires_capture') {
      throw new ExternalProviderError(`Stripe PaymentIntent ${data.id} is ${data.status}, not authorized`, 422, true);
    }
    const charge = typeof data.latest_charge === 'object' ? data.latest_charge : null;
    const captureBefore = charge?.payment_method_details?.card?.capture_before;
    return {
      authorizationId: data.id,
      amountUsd: usd(data.amount_capturable ?? data.amount),
      currency: data.currency.toUpperCase(),
      expiresAt: captureBefore ? new Date(captureBefore * 1000).toISOString() : null,
      ...masked(charge?.payment_method_details?.card),
      raw: data,
    };
  }

  /** Deleting the customer removes its saved card with it. */
  async deleteSavedCard(input: { customerId: string }): Promise<void> {
    await this.call('DELETE', `/v1/customers/${encodeURIComponent(input.customerId)}`).catch((err: unknown) => {
      if (!(err instanceof ExternalProviderError && err.httpStatus === 404)) throw err;
    });
  }

  async voidAuthorization(input: { authorizationId: string; requestId: string }): Promise<void> {
    await this.call('POST', `/v1/payment_intents/${encodeURIComponent(input.authorizationId)}/cancel`, {}, input.requestId);
  }

  // `finalCapture` has no Stripe counterpart: capturing less than the hold always releases the rest.
  async captureAuthorization(input: {
    authorizationId: string;
    amountUsd: number;
    finalCapture: boolean;
    requestId: string;
  }): Promise<CaptureAuthorizationResult> {
    let data: Intent;
    try {
      data = await this.call<Intent>(
        'POST',
        `/v1/payment_intents/${encodeURIComponent(input.authorizationId)}/capture`,
        { amount_to_capture: cents(input.amountUsd), 'expand[]': 'latest_charge.balance_transaction' },
        input.requestId,
      );
      delete data.client_secret;
    } catch (err) {
      // 402 = the card refused the capture (Stripe `card_error`): a final decline, not a retry.
      if (err instanceof ExternalProviderError && err.httpStatus === 402) {
        return { captureId: '', capturedAmountUsd: 0, providerFeeUsd: null, netAmountUsd: null, declined: true, raw: { error: err.message } };
      }
      throw err;
    }
    const charge = typeof data.latest_charge === 'object' ? data.latest_charge : null;
    if (!charge) throw new ExternalProviderError('Stripe capture response missing charge', 502, false);
    return {
      captureId: charge.id,
      capturedAmountUsd: usd(data.amount_received ?? cents(input.amountUsd)),
      ...feeAndNet(charge),
      declined: false,
      raw: data,
    };
  }

  async refundCapture(input: {
    captureId: string;
    amountUsd: number;
    note?: string;
    requestId: string;
  }): Promise<RefundCaptureResult> {
    const data = await this.call<{ id: string; amount: number }>(
      'POST',
      '/v1/refunds',
      { charge: input.captureId, amount: cents(input.amountUsd), 'metadata[note]': input.note?.slice(0, 500) },
      input.requestId,
    );
    // Stripe keeps its processing fee on refunds and does not report one here.
    return { refundId: data.id, refundedAmountUsd: usd(data.amount), refundedFeeUsd: null, raw: data };
  }

  async getAuthorization(input: { authorizationId: string }): Promise<{ status: string }> {
    const pi = await this.intent(input.authorizationId);
    if (pi.status === 'requires_capture') return { status: 'CREATED' };
    if (pi.status === 'succeeded') return { status: 'CAPTURED' };
    // Stripe cancels an uncaptured hold itself when the card authorization runs out.
    if (pi.status === 'canceled') return { status: isStripeHoldExpired(pi.cancellation_reason) ? 'EXPIRED' : 'VOIDED' };
    return { status: 'PENDING' };
  }

  async getCapture(input: { captureId: string }): ReturnType<PaymentProviderPort['getCapture']> {
    const ch = await this.call<Charge>('GET', `/v1/charges/${encodeURIComponent(input.captureId)}`, { 'expand[]': 'balance_transaction' });
    // API versions before 2025-03-31.basil count the released rest of a partial capture as refunded; there the balance
    // transaction covers the whole hold, so the difference is taken off again.
    const captured = ch.amount_captured ?? ch.amount ?? 0;
    const settled = usdBalance(ch)?.amount;
    const rest = (ch.amount ?? 0) - captured;
    // Without the balance transaction nothing tells the released rest from a refund at least as large: ask again later.
    if (settled == null && !ch.refunded && rest > 0 && (ch.amount_refunded ?? 0) >= rest) {
      throw new ExternalProviderError('Stripe partial capture: refunded amount not known yet', 502, false);
    }
    const released = Math.max(0, (settled ?? 0) - (ch.amount_captured ?? Infinity));
    // `refunded` means all of it came back, whatever amount_refunded includes.
    const refunded = ch.refunded && ch.amount_captured != null ? captured : (ch.amount_refunded ?? 0) - released;
    const money = { refundedAmountUsd: usd(refunded), ...feeAndNet(ch) };
    if (ch.refunded) return { status: 'REFUNDED', ...money };
    if (refunded > 0) return { status: 'PARTIALLY_REFUNDED', ...money };
    return { status: ch.status === 'succeeded' ? 'COMPLETED' : ch.status === 'failed' ? 'DECLINED' : 'PENDING', ...money };
  }

  // Fails closed: Stripe signs the raw request bytes, which the Stripe webhook route checks with `verifyStripeSignature`.
  async verifyWebhookSignature(): Promise<boolean> {
    return false;
  }
}

/** `Stripe-Signature: t=<unix>,v1=<hex>` — HMAC-SHA256 of `<t>.<raw body>`, rejected outside the 5-minute tolerance. */
export function verifyStripeSignature(rawBody: string, header: string, secret: string, nowMs = Date.now()): boolean {
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t || !/^\d+$/.test(t) || Math.abs(nowMs / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return parts.some(([k, v]) => {
    if (k !== 'v1' || !v || !/^[0-9a-f]{64}$/.test(v)) return false;
    return timingSafeEqual(Buffer.from(v, 'hex'), expected);
  });
}
