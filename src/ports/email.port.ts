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
