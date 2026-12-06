export interface SendTelegramInput {
  chatId: string;
  text: string;
  /** Telegram parse_mode; omit for plain text. */
  parseMode?: 'HTML';
  /** Used by DevGuardTelegramAdapter to annotate original destination in non-prod. */
  targetLabel?: string;
}

export interface SendTelegramResult {
  messageId: string | null;
  skipped?: boolean;
}

export interface TelegramNotifierPort {
  sendMessage(input: SendTelegramInput): Promise<SendTelegramResult>;
}
