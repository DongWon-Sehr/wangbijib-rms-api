export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  tags?: string[];
}

export interface SendEmailResult {
  provider: string;
  providerMessageId: string | null;
  dryRun?: boolean;
}

// Per-call timeout for PayPal, Stripe and Brevo. A hung call must not hold a request or the outbox lock. The abort is
// not an ExternalProviderError, so every caller treats it as transient (retried, never a permanent failure).
export const PROVIDER_TIMEOUT_MS = 15_000;

export class ExternalProviderError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'ExternalProviderError';
  }
}

export interface EmailProviderPort {
  sendEmail(input: SendEmailInput): Promise<SendEmailResult>;
}
