import {
  ExternalProviderError,
  type EmailProviderPort,
  type SendEmailInput,
  type SendEmailResult,
} from '../../ports/email.port.js';

function parseFromHeader(from: string): { name?: string; email: string } {
  const m = /^(.*)<([^>]+)>$/.exec(from.trim());
  if (m) {
    const name = m[1]?.trim().replace(/^"|"$/g, '');
    const email = m[2]!.trim();
    return name ? { name, email } : { email };
  }
  return { email: from.trim() };
}

export class BrevoEmailAdapter implements EmailProviderPort {
  private readonly sender: { name?: string; email: string };

  constructor(
    private readonly apiKey: string,
    from: string,
    private readonly replyTo: string,
  ) {
    this.sender = parseFromHeader(from);
  }

  async sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': this.apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender: this.sender,
        replyTo: { email: this.replyTo },
        to: [{ email: input.to }],
        subject: input.subject,
        htmlContent: input.html,
        ...(input.tags?.length ? { tags: input.tags } : {}),
      }),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw new ExternalProviderError(
        `Brevo error ${res.status}: ${bodyText.slice(0, 300)}`,
        res.status,
        permanent,
      );
    }

    const data = (await res.json().catch(() => ({}))) as { messageId?: string };
    return {
      provider: 'brevo',
      providerMessageId: data.messageId ?? null,
    };
  }
}

export class DevGuardEmailAdapter implements EmailProviderPort {
  private readonly allowlist: Set<string>;
  private readonly whitelistDomains: Set<string>;

  constructor(
    private readonly inner: EmailProviderPort | null,
    private readonly dryRun: boolean,
    allowlist: string[],
    whitelistDomains: string[],
  ) {
    this.allowlist = new Set(allowlist.map((e) => e.trim().toLowerCase()).filter(Boolean));
    this.whitelistDomains = new Set(
      whitelistDomains.map((d) => d.trim().toLowerCase()).filter(Boolean),
    );
  }

  private isAllowed(email: string): boolean {
    const norm = email.trim().toLowerCase();
    if (this.allowlist.has(norm)) return true;
    const domain = norm.split('@')[1];
    return Boolean(domain && this.whitelistDomains.has(domain));
  }

  async sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
    if (this.dryRun || !this.inner || !this.isAllowed(input.to)) {
      return {
        provider: 'brevo',
        providerMessageId: `dryrun_${Date.now()}`,
        dryRun: true,
      };
    }
    return this.inner.sendEmail({
      ...input,
      subject: input.subject.startsWith('[DEV]') ? input.subject : `[DEV] ${input.subject}`,
    });
  }
}

export class FakeEmailAdapter implements EmailProviderPort {
  public sent: SendEmailInput[] = [];
  public failNext: Error | null = null;

  async sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.sent.push(input);
    return {
      provider: 'brevo',
      providerMessageId: `fake-msg-${this.sent.length}`,
    };
  }
}
