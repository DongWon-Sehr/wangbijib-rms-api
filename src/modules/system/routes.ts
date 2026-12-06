import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const healthData = z.object({
  status: z.enum(['ok', 'error']),
  db: z.enum(['connected', 'disconnected']),
  timestamp: z.iso.datetime(),
});

export interface SystemRoutesOptions {
  checkDb: () => Promise<boolean>;
}

export const systemRoutes: FastifyPluginAsyncZod<SystemRoutesOptions> = async (app, opts) => {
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
        status: ok ? ('ok' as const) : ('error' as const),
        db: ok ? ('connected' as const) : ('disconnected' as const),
        timestamp: new Date().toISOString(),
      };
      return reply.status(ok ? 200 : 503).send({ data });
    },
  );
};
