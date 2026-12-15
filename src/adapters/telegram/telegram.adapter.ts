import { ExternalProviderError } from '../../ports/email.port.js';
import type {
  SendTelegramInput,
  SendTelegramResult,
  TelegramNotifierPort,
} from '../../ports/telegram.port.js';

// Connect-level failures: the request never reached Telegram, so sending again cannot duplicate the message.
const CONNECT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);
// Per attempt (each post() makes its own signal): a normal send takes well under 1 s, connect waits up to 2.5 s per address.
const REQUEST_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 1_000;

function isConnectError(err: unknown): boolean {
  const code = err instanceof Error ? (err.cause as { code?: string } | undefined)?.code : undefined;
  return err instanceof TypeError && !!code && CONNECT_ERROR_CODES.has(code);
}

export class TelegramBotAdapter implements TelegramNotifierPort {
  constructor(
    private readonly botToken: string,
    private readonly retryDelayMs = RETRY_DELAY_MS,
  ) {}

  async sendMessage(input: SendTelegramInput): Promise<SendTelegramResult> {
    const post = () =>
      fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: input.chatId,
          text: input.text,
          ...(input.parseMode ? { parse_mode: input.parseMode } : {}),
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    // One immediate retry on a connect failure, so a transient one is not turned into a minutes-long outbox backoff.
    const res = await post().catch(async (err: unknown) => {
      if (!isConnectError(err)) throw err;
      await new Promise((r) => setTimeout(r, this.retryDelayMs));
      return post();
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw new ExternalProviderError(
        `Telegram error ${res.status}: ${bodyText}`,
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
    private readonly prefix = '[DEV]',
  ) {}

  async sendMessage(input: SendTelegramInput): Promise<SendTelegramResult> {
    // Non-prod never reaches real branch/HQ chats: without TELEGRAM_CHAT_ID_TEST the send is skipped
    // (recorded as SKIPPED in telegram_logs).
    if (!this.inner || !this.testChatId) {
      return { messageId: null, skipped: true };
    }
    const chatId = this.testChatId;
    const text = input.text.startsWith(this.prefix) ? input.text : `${this.prefix} ${input.text}`;
    return this.inner.sendMessage({
      chatId,
      text,
      ...(input.parseMode ? { parseMode: input.parseMode } : {}),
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
