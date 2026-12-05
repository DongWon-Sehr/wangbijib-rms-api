export interface CreateOrderResult {
  orderId: string;
  approvalUrl: string | null;
  raw?: Record<string, unknown>;
}

export interface AuthorizeOrderResult {
  authorizationId: string;
  amountUsd: number;
  currency: string;
  expiresAt: string | null;
  raw?: Record<string, unknown>;
}

export interface CaptureAuthorizationResult {
  captureId: string;
  capturedAmountUsd: number;
  paypalFeeUsd: number | null;
  netAmountUsd: number | null;
  declined?: boolean;
  raw?: Record<string, unknown>;
}

export interface RefundCaptureResult {
  refundId: string;
  refundedAmountUsd: number;
  raw?: Record<string, unknown>;
}

export interface PaymentProviderPort {
  createOrder(input: {
    amountUsd: number;
    referenceId: string;
    description: string;
    requestId: string;
  }): Promise<CreateOrderResult>;

  authorizeOrder(input: { orderId: string; requestId: string }): Promise<AuthorizeOrderResult>;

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

  verifyWebhookSignature(input: {
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
    webhookId: string;
  }): Promise<boolean>;
}
