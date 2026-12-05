import { ExternalProviderError } from '../../ports/email.port.js';
import type {
  SendTelegramInput,
  SendTelegramResult,
  TelegramNotifierPort,
} from '../../ports/telegram.port.js';

export class TelegramBotAdapter implements TelegramNotifierPort {
  constructor(private readonly botToken: string) {}

  async sendMessage(input: SendTelegramInput): Promise<SendTelegramResult> {
    const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: input.chatId,
        text: input.text,
        disable_web_page_preview: true,
      }),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw new ExternalProviderError(
        `Telegram error ${res.status}: ${bodyText.slice(0, 300)}`,
        res.status,
        permanent,
      );
    }

    const data = (await res.json().catch(() => ({}))) as {
      result?: { message_id?: number };
    };
    return {
      messageId: data.result?.message_id != null ? String(data.result.message_id) : null,
    };
  }
}

export class DevGuardTelegramAdapter implements TelegramNotifierPort {
  constructor(
    private readonly inner: TelegramNotifierPort | null,
    private readonly testChatId: string | undefined,
    private readonly appEnv: 'local' | 'dev',
  ) {}

  async sendMessage(input: SendTelegramInput): Promise<SendTelegramResult> {
    if (!this.inner || !this.testChatId) {
      return { messageId: null, skipped: true };
    }
    const header = [
      `[API] ℹ️ ${this.appEnv} 알림`,
      `원래 대상: ${input.targetLabel ?? input.chatId}`,
      `환경: ${this.appEnv}`,
      '',
    ].join('\n');
    return this.inner.sendMessage({
      chatId: this.testChatId,
      text: `${header}${input.text}`,
    });
  }
}

export class FakeTelegramAdapter implements TelegramNotifierPort {
  public sent: SendTelegramInput[] = [];
  public failForChatId: string | null = null;
  public failNext: Error | null = null;

  async sendMessage(input: SendTelegramInput): Promise<SendTelegramResult> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    if (this.failForChatId && input.chatId === this.failForChatId) {
      throw new ExternalProviderError('Forbidden: bot was kicked from the group chat', 403, true);
    }
    this.sent.push(input);
    return { messageId: `fake-tg-${this.sent.length}` };
  }
}
