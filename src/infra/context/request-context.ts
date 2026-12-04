import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

export type ActorType = 'GUEST' | 'ADMIN' | 'SYSTEM' | 'WEBHOOK';

export interface RequestContext {
  requestId: string;
  ip: string;
  userAgent: string | undefined;
  actorType: ActorType;
  actorId?: string;
  actorEmail?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

export function registerRequestContext(app: FastifyInstance): void {
  app.addHook('onRequest', (req, _reply, done) => {
    const ctx: RequestContext = {
      requestId: req.id,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      actorType: 'GUEST',
    };
    storage.run(ctx, done);
  });
}
