import { ExternalProviderError } from '../ports/email.port.js';
import type { PaymentProviderPort } from '../ports/payment.port.js';

// Stripe object ids carry a type prefix (PaymentIntent, charge, refund); PayPal ids never look like this.
const isStripeId = (id: string) => /^(pi|ch|re|seti)_/.test(id);

/** One port over both providers: a new order goes where the caller says, every later call follows the id. */
export class RoutingPaymentAdapter implements PaymentProviderPort {
  constructor(
    private readonly paypal: PaymentProviderPort,
    stripe: PaymentProviderPort | null,
  ) {
    // Without a Stripe key every Stripe call fails loudly instead of landing on PayPal.
    const off = () => Promise.reject(new ExternalProviderError('Stripe is not configured', 503, true));
    this.stripe = stripe ?? {
      createOrder: off,
      authorizeOrder: off,
      authorizeSavedCard: off,
      deleteSavedCard: off,
      voidAuthorization: off,
      captureAuthorization: off,
      refundCapture: off,
      getAuthorization: off,
      getCapture: off,
      verifyWebhookSignature: async () => false,
    };
  }
  private readonly stripe: PaymentProviderPort;

  private by(id: string): PaymentProviderPort {
    return isStripeId(id) ? this.stripe : this.paypal;
  }

  createOrder: PaymentProviderPort['createOrder'] = (i) => (i.provider === 'stripe' ? this.stripe : this.paypal).createOrder(i);
  authorizeOrder: PaymentProviderPort['authorizeOrder'] = (i) => this.by(i.orderId).authorizeOrder(i);
  // Only Stripe saves cards.
  authorizeSavedCard: PaymentProviderPort['authorizeSavedCard'] = (i) => this.stripe.authorizeSavedCard(i);
  deleteSavedCard: PaymentProviderPort['deleteSavedCard'] = (i) => this.stripe.deleteSavedCard(i);
  voidAuthorization: PaymentProviderPort['voidAuthorization'] = (i) => this.by(i.authorizationId).voidAuthorization(i);
  captureAuthorization: PaymentProviderPort['captureAuthorization'] = (i) => this.by(i.authorizationId).captureAuthorization(i);
  refundCapture: PaymentProviderPort['refundCapture'] = (i) => this.by(i.captureId).refundCapture(i);
  getAuthorization: PaymentProviderPort['getAuthorization'] = (i) => this.by(i.authorizationId).getAuthorization(i);
  getCapture: PaymentProviderPort['getCapture'] = (i) => this.by(i.captureId).getCapture(i);
  // Only the PayPal webhook route goes through the port.
  verifyWebhookSignature: PaymentProviderPort['verifyWebhookSignature'] = (i) => this.paypal.verifyWebhookSignature(i);
}
