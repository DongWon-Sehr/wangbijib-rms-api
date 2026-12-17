import { readFileSync } from 'node:fs';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

// AGENTS.md "앱 버전": package.json is the single source (same relative path from src/ and dist/).
export const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const healthData = z.object({
  version: z.string(),
  status: z.enum(['ok', 'error']),
  db: z.enum(['connected', 'disconnected']),
  timestamp: z.iso.datetime(),
});

export interface SystemRoutesOptions {
  checkDb: () => Promise<boolean>;
}

// Brand logo for mails and the console mail preview (same relative path from src/ and dist/).
const logo = readFileSync(new URL('../../../assets/brand/wangbijib-logo.png', import.meta.url));

export const systemRoutes: FastifyPluginAsyncZod<SystemRoutesOptions> = async (app, opts) => {
  app.get('/api/v1/assets/brand/wangbijib-logo.png', { schema: { hide: true } }, (_req, reply) =>
    reply
      .header('content-type', 'image/png')
      .header('cache-control', 'public, max-age=86400')
      // Shown inside the console (another origin) and by mail image proxies.
      .header('cross-origin-resource-policy', 'cross-origin')
      .send(logo),
  );

  app.get(
    '/health',
    {
      schema: {
        tags: ['system'],
        summary: 'API process and PostgreSQL health check',
        response: {
          200: z.object({ data: healthData }),
          503: z.object({ data: healthData }),
        },
      },
    },
    async (_req, reply) => {
      const ok = await opts.checkDb().catch(() => false);
      const data = {
        version,
        status: ok ? ('ok' as const) : ('error' as const),
        db: ok ? ('connected' as const) : ('disconnected' as const),
        timestamp: new Date().toISOString(),
      };
      return reply.status(ok ? 200 : 503).send({ data });
    },
  );
};
