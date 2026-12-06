import type { BotProtectionPort, BotProtectionVerifyResult } from '../../ports/bot-protection.port.js';

export class FakeBotProtectionAdapter implements BotProtectionPort {
  readonly calls: Array<{ token: string; remoteIp?: string }> = [];

  constructor(private result: BotProtectionVerifyResult = { ok: true }) {}

  setResult(result: BotProtectionVerifyResult): void {
    this.result = result;
  }

  async verify(token: string, remoteIp?: string): Promise<BotProtectionVerifyResult> {
    this.calls.push({ token, ...(remoteIp !== undefined ? { remoteIp } : {}) });
    return this.result;
  }
}
