import { ExternalProviderError } from './email.port.js';

export interface CreateOrderResult {
  orderId: string;
  approvalUrl: string | null;
  /** Stripe only: handed to the browser to confirm the card, never stored. */
  clientSecret?: string;
  raw?: Record<string, unknown>;
}

/**
 * The provider authorized the order but did not place a hold (PayPal authorization status PENDING, DENIED, ...).
 * Permanent for this call: the reservation is not confirmed. A PENDING one that completes later arrives as a late
 * PAYMENT.AUTHORIZATION.CREATED webhook and is voided like any late hold.
 */
export class AuthorizationNotHeldError extends ExternalProviderError {
  constructor(
    readonly authorizationId: string,
    readonly status: string,
  ) {
    super(`Authorization ${authorizationId} is ${status}, not CREATED`, 422, true);
    this.name = 'AuthorizationNotHeldError';
  }
}

export interface AuthorizeOrderResult {
  /** Empty when the order only saved a card (`savedCard`): nothing is held yet. */
  authorizationId: string;
  savedCard?: { customerId: string; paymentMethodId: string };
  /** Brand and last digits of the card, when the provider tells. */
  card?: { brand: string; last4: string };
  amountUsd: number;
  currency: string;
  expiresAt: string | null;
  raw?: Record<string, unknown>;
}

export interface CaptureAuthorizationResult {
  captureId: string;
  capturedAmountUsd: number;
  providerFeeUsd: number | null;
  netAmountUsd: number | null;
  declined?: boolean;
  raw?: Record<string, unknown>;
}

export interface RefundCaptureResult {
  refundId: string;
  refundedAmountUsd: number;
  // PayPal fee returned to the merchant by this refund; null when PayPal did not report it.
  refundedFeeUsd: number | null;
  raw?: Record<string, unknown>;
}

export interface PaymentProviderPort {
  createOrder(input: {
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
    /** ISO 3166-1 alpha-2 from the guest's phone; preselects the card form's billing country (default: buyer IP). */
    payerCountryCode?: string;
    /** Which provider opens the order; later calls find theirs by the id. Default: PayPal. */
    provider?: 'paypal' | 'stripe';
    /** Stripe only: save the card without holding money; the hold comes later from `authorizeSavedCard`. */
    saveCardOnly?: boolean;
  }): Promise<CreateOrderResult>;

  authorizeOrder(input: { orderId: string; requestId: string }): Promise<AuthorizeOrderResult>;

  /** Places the hold on a card saved earlier, without the guest present. A refusal throws a permanent ExternalProviderError. */
  authorizeSavedCard(input: {
    customerId: string;
    paymentMethodId: string;
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
  }): Promise<AuthorizeOrderResult>;

  /** Removes a saved card (and its customer) at the provider. Already gone counts as done. */
  deleteSavedCard(input: { customerId: string }): Promise<void>;

  voidAuthorization(input: { authorizationId: string; requestId: string }): Promise<void>;

  captureAuthorization(input: {
    authorizationId: string;
    amountUsd: number;
    finalCapture: boolean;
    requestId: string;
  }): Promise<CaptureAuthorizationResult>;

  refundCapture(input: {
    captureId: string;
    amountUsd: number;
    note?: string;
    requestId: string;
  }): Promise<RefundCaptureResult>;

  // Read-only status lookups used to reconcile retried outbox jobs (payment-and-deposit-policy.md 6.4).
  // PayPal statuses, e.g. authorization CREATED | CAPTURED | PARTIALLY_CAPTURED | VOIDED | EXPIRED | DENIED,
  // capture COMPLETED | DECLINED | PARTIALLY_REFUNDED | REFUNDED | PENDING.
  getAuthorization(input: { authorizationId: string }): Promise<{ status: string }>;

  // Stripe also reports the money: its webhook and fee lookup have no other source. Fee and net are null until known in USD.
  getCapture(input: { captureId: string }): Promise<{
    status: string;
    refundedAmountUsd?: number;
    providerFeeUsd?: number | null;
    netAmountUsd?: number | null;
  }>;

  verifyWebhookSignature(input: {
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
    webhookId: string;
  }): Promise<boolean>;
}
