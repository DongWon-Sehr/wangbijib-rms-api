import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyServerOptions } from 'fastify';
import swagger from '@fastify/swagger';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { createAdapters, type AppAdapters } from './adapters/index.js';
import type { Env } from './config/env.js';
import { registerRequestContext } from './infra/context/request-context.js';
import type { Db } from './infra/db/client.js';
import { registerCors } from './infra/http/cors.js';
import { registerErrorHandlers } from './infra/http/errors.js';
import { RateLimiter } from './infra/http/rate-limit.js';
import { loggerOptions } from './infra/logger/pino.js';
import { adminReservationRoutes } from './modules/admin-reservations/routes.js';
import { adminAuthRoutes } from './modules/auth/routes.js';
import { publicBranchRoutes } from './modules/branches/routes.js';
import { publicManageRoutes } from './modules/reservations/manage-routes.js';
import { publicReservationRoutes } from './modules/reservations/routes.js';
import { publicSlotRoutes } from './modules/slots/routes.js';
import { systemRoutes } from './modules/system/routes.js';

export interface AppDeps {
  env: Env;
  db?: Db;
  checkDb: () => Promise<boolean>;
  adapters?: Partial<AppAdapters>;
  logger?: FastifyServerOptions['logger'];
}

// App factory + composition root (backend-architecture.md 3.1). Tests build it with fakes.
export async function buildApp(deps: AppDeps) {
  const { env } = deps;
  const base = Fastify({
    logger: deps.logger ?? loggerOptions(env) ?? false,
    trustProxy: env.TRUST_PROXY,
    routerOptions: { maxParamLength: 200 },
    genReqId: () => `req_${randomUUID()}`,
  });
  base.setValidatorCompiler(validatorCompiler);
  base.setSerializerCompiler(serializerCompiler);
  registerRequestContext(base);
  registerCors(base, [env.BOOKING_ORIGIN, env.CONSOLE_ORIGIN]);
  registerErrorHandlers(base);
  const app = base.withTypeProvider<ZodTypeProvider>();

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Wangbijib RMS API', version: '1.0.0' },
    },
    transform: jsonSchemaTransform,
  });
  // /openapi.json is exposed only outside prod (backend-architecture.md 7.1).
  if (env.APP_ENV !== 'prod') {
    app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  }

  const adapters: AppAdapters = { ...createAdapters(env), ...deps.adapters };
  const rateLimiter = new RateLimiter(adapters.clock);

  await app.register(systemRoutes, { checkDb: deps.checkDb });
  await app.register(publicBranchRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    rateLimiter,
  });
  await app.register(publicSlotRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    appSecret: env.APP_SECRET,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
  });
  await app.register(publicReservationRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    appSecret: env.APP_SECRET,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
  });
  await app.register(publicManageRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    manageTokenSecret: env.MANAGE_TOKEN_SECRET,
    bookingOrigin: env.BOOKING_ORIGIN,
    clock: adapters.clock,
    botProtection: adapters.botProtection,
    rateLimiter,
  });

  await app.register(adminAuthRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    oauth: adapters.oauth,
    rateLimiter,
    appSecret: env.APP_SECRET,
    appEnv: env.APP_ENV,
    consoleOrigin: env.CONSOLE_ORIGIN,
    cookieDomain: env.COOKIE_DOMAIN,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    ...(env.BOOTSTRAP_ADMIN_EMAIL ? { bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL } : {}),
  });
  await app.register(adminReservationRoutes, {
    ...(deps.db ? { db: deps.db } : {}),
    clock: adapters.clock,
    sessionCookieName: env.SESSION_COOKIE_NAME,
    consoleOrigin: env.CONSOLE_ORIGIN,
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
