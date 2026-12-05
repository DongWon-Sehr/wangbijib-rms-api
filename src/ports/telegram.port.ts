export interface SendTelegramInput {
  chatId: string;
  text: string;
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
