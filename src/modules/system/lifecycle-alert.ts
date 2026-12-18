import type { FastifyInstance } from 'fastify';
import { sendDevAlertTelegram } from '../notifications/outbox.js';

type AlertDeps = Parameters<typeof sendDevAlertTelegram>[0];

// [서버] alert when the API process starts listening and when it shuts down on a signal (deploy, restart).
// A crash or OOM kill sends no stop alert; check-host.sh reports the container restart, and the restart sends a start alert.
// Local runs (a developer's machine) send nothing: restarts there are noise in the DEV chat.
export function registerLifecycleAlerts(app: FastifyInstance, deps: AlertDeps, appEnv: string, version: string): void {
  if (appEnv === 'local') return;
  const info = `환경: ${appEnv}\n버전: ${version}`;
  app.addHook('onReady', async () => {
    // Not awaited: Telegram must not delay listen.
    void sendDevAlertTelegram(deps, 'SERVER_STARTED', `[서버] API - 시작\n${info}`);
  });
  app.addHook('onClose', async () => {
    await sendDevAlertTelegram(deps, 'SERVER_STOPPED', `[서버] API - 종료\n${info}`);
  });
}
