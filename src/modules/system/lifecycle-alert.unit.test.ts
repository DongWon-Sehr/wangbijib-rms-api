import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

const send = vi.fn(async () => {});
vi.mock('../notifications/outbox.js', () => ({ sendSystemAlertTelegram: send }));
const { registerLifecycleAlerts } = await import('./lifecycle-alert.js');

describe('API server start/stop [시스템] alert', () => {
  it('sends a start alert when ready and a stop alert on close, with env and version', async () => {
    const app = Fastify();
    const deps = {} as Parameters<typeof registerLifecycleAlerts>[1];
    registerLifecycleAlerts(app, deps, 'prod', '1.2.3');
    await app.ready();
    expect(send).toHaveBeenCalledWith(deps, 'SERVER_STARTED', '[시스템] API 서버 시작\n환경: prod\n버전: 1.2.3');
    await app.close();
    expect(send).toHaveBeenLastCalledWith(deps, 'SERVER_STOPPED', '[시스템] API 서버 종료\n환경: prod\n버전: 1.2.3');
    expect(send).toHaveBeenCalledTimes(2);
  });
});
