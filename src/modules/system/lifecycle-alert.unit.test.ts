import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn(async () => {});
vi.mock('../notifications/outbox.js', () => ({ sendSystemAlertTelegram: send }));
const { registerLifecycleAlerts } = await import('./lifecycle-alert.js');

describe('API server start/stop [시스템] alert', () => {
  beforeEach(() => send.mockClear());

  it.each(['dev', 'prod'])('%s: sends a start alert when ready and a stop alert on close, with env and version', async (appEnv) => {
    const app = Fastify();
    const deps = {} as Parameters<typeof registerLifecycleAlerts>[1];
    registerLifecycleAlerts(app, deps, appEnv, '1.2.3');
    await app.ready();
    expect(send).toHaveBeenCalledWith(deps, 'SERVER_STARTED', `[시스템] API 서버 시작\n환경: ${appEnv}\n버전: 1.2.3`);
    await app.close();
    expect(send).toHaveBeenLastCalledWith(deps, 'SERVER_STOPPED', `[시스템] API 서버 종료\n환경: ${appEnv}\n버전: 1.2.3`);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('local: sends nothing on start or stop', async () => {
    const app = Fastify();
    registerLifecycleAlerts(app, {} as Parameters<typeof registerLifecycleAlerts>[1], 'local', '1.2.3');
    await app.ready();
    await app.close();
    expect(send).not.toHaveBeenCalled();
  });
});
