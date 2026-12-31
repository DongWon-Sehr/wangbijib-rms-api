import { randomUUID } from 'node:crypto';
import { ExternalProviderError, PROVIDER_TIMEOUT_MS } from '../../ports/email.port.js';
import {
  AuthorizationNotHeldError,
  type AuthorizeOrderResult,
  type CaptureAuthorizationResult,
  type CreateOrderResult,
  type PaymentProviderPort,
  type RefundCaptureResult,
} from '../../ports/payment.port.js';

export class PayPalPaymentAdapter implements PaymentProviderPort {
  private readonly baseUrl: string;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;

  constructor(
    env: 'sandbox' | 'live',
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {
    this.baseUrl =
      env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAtMs - 60_000) {
      return this.cachedToken.token;
    }
    const creds = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const res = await fetch(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${creds}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new ExternalProviderError(`PayPal OAuth failed (${res.status})`, res.status, false);
    }
    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.cachedToken = {
      token: data.access_token,
      expiresAtMs: Date.now() + data.expires_in * 1000,
    };
    return data.access_token;
  }

  /** Read-only access for scripts (import-legacy-charges.ts). */
  get<T>(path: string): Promise<T> {
    return this.call<T>('GET', path);
  }

  /** Console connection check: the credentials must get a fresh token. */
  async checkConnection(): Promise<void> {
    this.cachedToken = null;
    await this.getAccessToken();
  }

  private async call<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    requestId?: string,
    prefer?: 'return=representation',
  ): Promise<T> {
    const token = await this.getAccessToken();
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(requestId ? { 'PayPal-Request-Id': requestId } : {}),
        ...(prefer ? { prefer } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });

    if (res.status === 204) return {} as T;
    const text = await res.text();
    // Status first: gateway HTML / plain-text error bodies must keep the HTTP status and 4xx permanence.
    if (!res.ok) {
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw new ExternalProviderError(
        `PayPal ${method} ${path} failed (${res.status}): ${text}`,
        res.status,
        permanent,
      );
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async createOrder(input: {
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
    payerCountryCode?: string;
  }): Promise<CreateOrderResult> {
    const data = await this.call<{
      id: string;
      links?: Array<{ rel: string; href: string }>;
    }>(
      'POST',
      '/v2/checkout/orders',
      {
        intent: 'AUTHORIZE',
        application_context: {
          shipping_preference: 'NO_SHIPPING',
        },
        // Skipped for 'UNKNOWN' (unparseable phone): PayPal then falls back to the buyer's IP country.
        ...(/^[A-Z]{2}$/.test(input.payerCountryCode ?? '')
          ? { payer: { address: { country_code: input.payerCountryCode } } }
          : {}),
        purchase_units: [
          {
            reference_id: input.referenceId,
            description: input.description,
            amount: { currency_code: 'USD', value: input.amountUsd.toFixed(2) },
          },
        ],
      },
      input.requestId,
    );
    const approve = data.links?.find((l) => l.rel === 'approve')?.href ?? null;
    return { orderId: data.id, approvalUrl: approve, raw: data as unknown as Record<string, unknown> };
  }

  async authorizeOrder(input: {
    orderId: string;
    requestId: string;
  }): Promise<AuthorizeOrderResult> {
    const data = await this.call<Record<string, unknown>>(
      'POST',
      `/v2/checkout/orders/${encodeURIComponent(input.orderId)}/authorize`,
      {},
      input.requestId,
    );
    const units = data.purchase_units as Array<{
      payments?: {
        authorizations?: Array<{
          id: string;
          status?: string;
          amount: { value: string; currency_code: string };
          expiration_time?: string;
        }>;
      };
    }>;
    const auth = units?.[0]?.payments?.authorizations?.[0];
    if (!auth) {
      throw new ExternalProviderError('PayPal authorize response missing authorization', 502, false);
    }
    // Only CREATED is a hold the deposit flow can rely on (PENDING is under PayPal review, DENIED holds nothing).
    if (auth.status && auth.status !== 'CREATED') throw new AuthorizationNotHeldError(auth.id, auth.status);
    // Card payments carry the masked card; a PayPal-wallet payment has none.
    const card = (data.payment_source as { card?: { brand?: string; last_digits?: string } } | undefined)?.card;
    return {
      authorizationId: auth.id,
      amountUsd: Number(auth.amount.value),
      currency: auth.amount.currency_code,
      expiresAt: auth.expiration_time ?? null,
      ...(card?.brand && card.last_digits ? { card: { brand: card.brand.toUpperCase(), last4: card.last_digits } } : {}),
      raw: data,
    };
  }

  // PayPal holds for 29 days from booking, so it never saves a card for later.
  async authorizeSavedCard(): Promise<AuthorizeOrderResult> {
    throw new ExternalProviderError('PayPal does not hold saved cards', 501, true);
  }

  async deleteSavedCard(): Promise<void> {
    throw new ExternalProviderError('PayPal does not hold saved cards', 501, true);
  }

  async voidAuthorization(input: { authorizationId: string; requestId: string }): Promise<void> {
    await this.call(
      'POST',
      `/v2/payments/authorizations/${encodeURIComponent(input.authorizationId)}/void`,
      undefined,
      input.requestId,
    );
  }

  async captureAuthorization(input: {
    authorizationId: string;
    amountUsd: number;
    finalCapture: boolean;
    requestId: string;
  }): Promise<CaptureAuthorizationResult> {
    const data = await this.call<{
      id: string;
      status?: string;
      amount?: { value: string };
      seller_receivable_breakdown?: {
        paypal_fee?: { value: string };
        net_amount?: { value: string };
      };
    }>(
      'POST',
      `/v2/payments/authorizations/${encodeURIComponent(input.authorizationId)}/capture`,
      {
        amount: { currency_code: 'USD', value: input.amountUsd.toFixed(2) },
        final_capture: input.finalCapture,
      },
      input.requestId,
      'return=representation', // default return=minimal omits seller_receivable_breakdown
    );
    return {
      captureId: data.id,
      capturedAmountUsd: Number(data.amount?.value ?? input.amountUsd),
      providerFeeUsd: data.seller_receivable_breakdown?.paypal_fee
        ? Number(data.seller_receivable_breakdown.paypal_fee.value)
        : null,
      netAmountUsd: data.seller_receivable_breakdown?.net_amount
        ? Number(data.seller_receivable_breakdown.net_amount.value)
        : null,
      declined: data.status === 'DECLINED',
      raw: data as unknown as Record<string, unknown>,
    };
  }

  async refundCapture(input: {
    captureId: string;
    amountUsd: number;
    note?: string;
    requestId: string;
  }): Promise<RefundCaptureResult> {
    const data = await this.call<{
      id: string;
      amount?: { value: string };
      seller_payable_breakdown?: { paypal_fee?: { value: string } };
    }>(
      'POST',
      `/v2/payments/captures/${encodeURIComponent(input.captureId)}/refund`,
      {
        amount: { currency_code: 'USD', value: input.amountUsd.toFixed(2) },
        ...(input.note ? { note_to_payer: input.note.slice(0, 255) } : {}),
      },
      input.requestId,
      'return=representation', // default return=minimal omits seller_payable_breakdown
    );
    const fee = data.seller_payable_breakdown?.paypal_fee;
    return {
      refundId: data.id,
      refundedAmountUsd: Number(data.amount?.value ?? input.amountUsd),
      refundedFeeUsd: fee ? Number(fee.value) : null,
      raw: data as unknown as Record<string, unknown>,
    };
  }

  async getAuthorization(input: { authorizationId: string }): Promise<{ status: string }> {
    const data = await this.call<{ status?: string }>(
      'GET',
      `/v2/payments/authorizations/${encodeURIComponent(input.authorizationId)}`,
    );
    return { status: data.status ?? 'UNKNOWN' };
  }

  async getCapture(input: { captureId: string }): Promise<{ status: string }> {
    const data = await this.call<{ status?: string }>(
      'GET',
      `/v2/payments/captures/${encodeURIComponent(input.captureId)}`,
    );
    return { status: data.status ?? 'UNKNOWN' };
  }

  async verifyWebhookSignature(input: {
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
    webhookId: string;
  }): Promise<boolean> {
    const h = (k: string) => {
      const v = input.headers[k];
      return Array.isArray(v) ? v[0] : v;
    };
    const data = await this.call<{ verification_status?: string }>(
      'POST',
      '/v1/notifications/verify-webhook-signature',
      {
        auth_algo: h('paypal-auth-algo'),
        cert_url: h('paypal-cert-url'),
        transmission_id: h('paypal-transmission-id'),
        transmission_sig: h('paypal-transmission-sig'),
        transmission_time: h('paypal-transmission-time'),
        webhook_id: input.webhookId,
        webhook_event: input.body,
      },
    );
    return data.verification_status === 'SUCCESS';
  }
}

export class FakePaymentAdapter implements PaymentProviderPort {
  public orders = new Map<string, { amountUsd: number; referenceId: string }>();
  public voidedIds: string[] = [];
  public authorizedOrderIds: string[] = [];
  public savedCardHolds: Array<{ customerId: string; amountUsd: number }> = [];
  public deletedSavedCards: string[] = [];
  public capturedIds: Array<{ authorizationId: string; amountUsd: number }> = [];
  public refundedIds: Array<{ captureId: string; amountUsd: number }> = [];
  public failNext: Error | null = null;
  public declineNextCapture = false;
  // PayPal-side state for reconcile lookups; tests may preset it to simulate split-brain.
  public authStatus = new Map<string, string>();
  public captureStatus = new Map<string, string>();
  // Stripe-only money fields of getCapture, by capture id.
  public captureMoney = new Map<string, { refundedAmountUsd?: number; providerFeeUsd?: number | null; netAmountUsd?: number | null }>();
  public webhookValid = true;
  private seq = 0;
  // Per-instance prefix: provider IDs are UNIQUE in reservation_payments, so a restarted local API must not reuse FAKE-ORDER-1.
  private readonly run = randomUUID().slice(0, 8);

  private throwIfFailNext(): void {
    if (!this.failNext) return;
    const err = this.failNext;
    this.failNext = null;
    throw err;
  }

  async createOrder(input: {
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
    payerCountryCode?: string;
    provider?: 'paypal' | 'stripe';
    saveCardOnly?: boolean;
  }): Promise<CreateOrderResult> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.seq += 1;
    const orderId = `${input.saveCardOnly ? 'FAKE-SETUP' : 'FAKE-ORDER'}-${this.run}-${this.seq}`;
    this.orders.set(orderId, { amountUsd: input.amountUsd, referenceId: input.referenceId });
    return {
      orderId,
      approvalUrl: `https://www.sandbox.paypal.com/checkoutnow?token=${orderId}`,
      ...(input.provider === 'stripe' ? { clientSecret: `fake_secret_${orderId}` } : {}),
    };
  }

  async authorizeOrder(input: { orderId: string; requestId: string }): Promise<AuthorizeOrderResult> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.authorizedOrderIds.push(input.orderId);
    const ord = this.orders.get(input.orderId);
    this.seq += 1;
    if (input.orderId.startsWith('FAKE-SETUP')) {
      return {
        authorizationId: '',
        amountUsd: 0,
        currency: 'USD',
        expiresAt: null,
        savedCard: { customerId: `FAKE-CUS-${this.run}-${this.seq}`, paymentMethodId: `FAKE-PM-${this.run}-${this.seq}` },
        card: { brand: 'VISA', last4: '4242' },
      };
    }
    return {
      authorizationId: `FAKE-AUTH-${this.run}-${this.seq}`,
      amountUsd: ord?.amountUsd ?? 100,
      currency: 'USD',
      expiresAt: new Date(Date.now() + 29 * 86_400_000).toISOString(),
    };
  }

  async deleteSavedCard(input: { customerId: string }): Promise<void> {
    this.deletedSavedCards.push(input.customerId);
  }

  async authorizeSavedCard(input: { customerId: string; amountUsd: number }): Promise<AuthorizeOrderResult> {
    this.throwIfFailNext();
    this.savedCardHolds.push({ customerId: input.customerId, amountUsd: input.amountUsd });
    this.seq += 1;
    return {
      authorizationId: `FAKE-AUTH-${this.run}-${this.seq}`,
      amountUsd: input.amountUsd,
      currency: 'USD',
      // Like a Stripe card hold: days, not PayPal's 29.
      expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    };
  }

  async voidAuthorization(input: { authorizationId: string }): Promise<void> {
    this.throwIfFailNext();
    this.voidedIds.push(input.authorizationId);
    this.authStatus.set(input.authorizationId, 'VOIDED');
  }

  async captureAuthorization(input: {
    authorizationId: string;
    amountUsd: number;
  }): Promise<CaptureAuthorizationResult> {
    this.throwIfFailNext();
    if (this.declineNextCapture) {
      this.declineNextCapture = false;
      return { captureId: '', capturedAmountUsd: 0, providerFeeUsd: null, netAmountUsd: null, declined: true };
    }
    this.capturedIds.push({
      authorizationId: input.authorizationId,
      amountUsd: input.amountUsd,
    });
    this.seq += 1;
    const fee = Number((input.amountUsd * 0.044 + 0.3).toFixed(2));
    this.authStatus.set(input.authorizationId, 'CAPTURED');
    this.captureStatus.set(`FAKE-CAP-${this.run}-${this.seq}`, 'COMPLETED');
    return {
      captureId: `FAKE-CAP-${this.run}-${this.seq}`,
      capturedAmountUsd: input.amountUsd,
      providerFeeUsd: fee,
      netAmountUsd: Number((input.amountUsd - fee).toFixed(2)),
    };
  }

  async refundCapture(input: {
    captureId: string;
    amountUsd: number;
  }): Promise<RefundCaptureResult> {
    this.throwIfFailNext();
    this.refundedIds.push({ captureId: input.captureId, amountUsd: input.amountUsd });
    this.captureStatus.set(input.captureId, 'REFUNDED');
    this.seq += 1;
    return {
      refundId: `FAKE-REF-${this.run}-${this.seq}`,
      refundedAmountUsd: input.amountUsd,
      refundedFeeUsd: Number((input.amountUsd * 0.044).toFixed(2)), // percentage part back, fixed $0.30 kept
    };
  }

  async getAuthorization(input: { authorizationId: string }): Promise<{ status: string }> {
    this.throwIfFailNext();
    return { status: this.authStatus.get(input.authorizationId) ?? 'CREATED' };
  }

  async getCapture(input: { captureId: string }): ReturnType<PaymentProviderPort['getCapture']> {
    this.throwIfFailNext();
    return { status: this.captureStatus.get(input.captureId) ?? 'COMPLETED', ...this.captureMoney.get(input.captureId) };
  }

  async verifyWebhookSignature(): Promise<boolean> {
    return this.webhookValid;
  }
}
