import type { FastifyInstance } from 'fastify';
import { sendSystemAlertTelegram } from '../notifications/outbox.js';

type AlertDeps = Parameters<typeof sendSystemAlertTelegram>[0];

// [시스템] alert when the API process starts listening and when it shuts down on a signal (deploy, restart).
// A crash or OOM kill sends no stop alert; check-host.sh reports the container restart, and the restart sends a start alert.
// Local runs (a developer's machine) send nothing: restarts there are noise in the HQ alert channel.
export function registerLifecycleAlerts(app: FastifyInstance, deps: AlertDeps, appEnv: string, version: string): void {
  if (appEnv === 'local') return;
  const info = `환경: ${appEnv}\n버전: ${version}`;
  app.addHook('onReady', async () => {
    // Not awaited: Telegram must not delay listen.
    void sendSystemAlertTelegram(deps, 'SERVER_STARTED', `[시스템] API 서버 시작\n${info}`);
  });
  app.addHook('onClose', async () => {
    await sendSystemAlertTelegram(deps, 'SERVER_STOPPED', `[시스템] API 서버 종료\n${info}`);
  });
}
