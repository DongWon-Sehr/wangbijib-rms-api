export interface BotProtectionVerifyResult {
  ok: boolean;
  errorCodes?: string[];
}

export interface BotProtectionPort {
  verify(token: string, remoteIp?: string): Promise<BotProtectionVerifyResult>;
}
