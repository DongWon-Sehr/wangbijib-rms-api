import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { NotFoundError } from '../../infra/http/errors.js';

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

// Public brand images in assets/public/brand (same relative path from src/ and dist/): mail logo, console mail preview, BIMI avatar.
const brandDir = fileURLToPath(new URL('../../../assets/public/brand', import.meta.url));
const assetTypes: Record<string, string> = {
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

export const systemRoutes: FastifyPluginAsyncZod<SystemRoutesOptions> = async (app, opts) => {
  // assets/public/ 아래만 외부 공개; 내부용 파일은 assets/ 의 다른 폴더에.
  app.get<{ Params: { file: string } }>('/api/v1/assets/brand/:file', { schema: { hide: true } }, async (req, reply) => {
    const name = req.params.file;
    const file = resolve(brandDir, name);
    const type = assetTypes[extname(file).toLowerCase()];
    // Image types only; one plain file name (no dotfiles, `..` or encoded slashes), nothing outside assets/public/brand.
    if (!type || name.startsWith('.') || /[\\/]/.test(name) || !file.startsWith(brandDir + sep)) {
      throw new NotFoundError('Asset not found.');
    }
    const body = await readFile(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR') throw new NotFoundError('Asset not found.');
      throw err;
    });
    return (
      reply
        .header('content-type', type)
        .header('cache-control', 'public, max-age=86400')
        // Shown inside the console (another origin) and by mail image proxies.
        .header('cross-origin-resource-policy', 'cross-origin')
        .send(body)
    );
  });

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
