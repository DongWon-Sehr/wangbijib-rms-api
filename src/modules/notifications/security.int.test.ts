import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailAdapter } from '../../adapters/email/brevo.adapter.js';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakePaymentAdapter } from '../../adapters/paypal/paypal.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { BypassBotProtectionAdapter } from '../../adapters/turnstile/turnstile.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import { adminUsers, type AdminRole } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession } from '../auth/session.js';
import { SSE_MAX_CONNECTIONS_PER_SESSION } from './routes.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const BOOKING_ORIGIN = 'http://localhost:5174';
const COOKIE_NAME = 'wbj_admin_session';
const WEBHOOK_SECRET = 'brevo-test-secret';

describe('security: CORS, SSE, admin rate limit, Brevo webhook secret, dev login (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let uri: string;
  let app: App;
  let baseUrl: string;
  let seq = 0;

  const build = async (extraEnv: Record<string, string> = {}) =>
    buildApp({
      env: loadEnv({
        ...fixtureEnvSource,
        NODE_ENV: 'test',
        DATABASE_URL: uri,
        CONSOLE_ORIGIN,
        BOOKING_ORIGIN,
        SESSION_COOKIE_NAME: COOKIE_NAME,
        EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
        ...extraEnv,
      }),
      db,
      checkDb: async () => true,
      eventBus: new AppEventBus(),
      enableScheduler: false,
      adapters: {
        clock: new FixedClockAdapter(new Date()),
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: new FakePaymentAdapter(),
      },
      logger: false,
    });

  async function makeUser(role: AdminRole) {
    seq += 1;
    const [u] = await db
      .insert(adminUsers)
      .values({ email: `sec${seq}@wangbijib.com`, name: `Sec ${seq}`, role, approvalStatus: 'APPROVED' })
      .returning();
    const { rawToken } = await createAdminSession(db, { userId: u!.id, now: new Date() });
    return { id: u!.id, cookie: `${COOKIE_NAME}=${rawToken}` };
  }

  const openStream = (cookie: string, signal?: AbortSignal) =>
    fetch(`${baseUrl}/api/v1/admin/events`, {
      headers: { cookie, origin: CONSOLE_ORIGIN },
      ...(signal ? { signal } : {}),
    });

  // Resolves with everything received once the server ends the stream (or rejects after timeoutMs).
  async function readUntilEnd(res: Response, timeoutMs = 5_000): Promise<string> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const timer = setTimeout(() => void reader.cancel('timeout'), timeoutMs);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
    } finally {
      clearTimeout(timer);
    }
    return text;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    app = await build();
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  it('exposes the Date header to allowed origins (booking clock-offset)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health', headers: { origin: BOOKING_ORIGIN } });
    expect(res.headers['access-control-allow-origin']).toBe(BOOKING_ORIGIN);
    expect(res.headers['access-control-expose-headers']).toBe('Date');
    expect(res.headers.date).toBeTruthy();
    const other = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    expect(other.headers['access-control-expose-headers']).toBeUndefined();
  });

  it('SSE response carries CORS headers and closes when the session is revoked', async () => {
    const admin = await makeUser('ADMIN');
    const res = await openStream(admin.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('access-control-allow-origin')).toBe(CONSOLE_ORIGIN);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');

    const ended = readUntilEnd(res);
    const logout = await fetch(`${baseUrl}/api/v1/admin/auth/logout`, {
      method: 'POST',
      headers: { cookie: admin.cookie, origin: CONSOLE_ORIGIN },
    });
    expect(logout.status).toBe(200);
    expect(await ended).toContain(': connected');
  });

  it('app.close() ends open SSE streams instead of waiting on them (graceful shutdown)', async () => {
    const own = await build();
    await own.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(own.server.address() as AddressInfo).port}/api/v1/admin/events`;
    const admin = await makeUser('ADMIN');
    const res = await fetch(url, { headers: { cookie: admin.cookie, origin: CONSOLE_ORIGIN } });
    expect(res.status).toBe(200);
    const ended = readUntilEnd(res);
    const started = Date.now();
    await own.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await ended).toContain(': connected');
  });

  it('SSE closes when an ADMIN disables the account', async () => {
    const admin = await makeUser('ADMIN');
    const viewer = await makeUser('VIEWER');
    const res = await openStream(viewer.cookie);
    expect(res.status).toBe(200);
    const ended = readUntilEnd(res);
    const disable = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/users/${viewer.id}`,
      headers: { cookie: admin.cookie, origin: CONSOLE_ORIGIN },
      payload: { approvalStatus: 'DISABLED' },
    });
    expect(disable.statusCode).toBe(200);
    await expect(ended).resolves.toContain(': connected');
  });

  it(`limits concurrent SSE connections per session to ${SSE_MAX_CONNECTIONS_PER_SESSION}`, async () => {
    const viewer = await makeUser('VIEWER');
    const ctrl = new AbortController();
    const streams = [];
    for (let i = 0; i < SSE_MAX_CONNECTIONS_PER_SESSION; i++) {
      const r = await openStream(viewer.cookie, ctrl.signal);
      expect(r.status).toBe(200);
      streams.push(r);
    }
    const extra = await openStream(viewer.cookie);
    expect(extra.status).toBe(429);
    expect(((await extra.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
    expect(extra.headers.get('access-control-allow-origin')).toBe(CONSOLE_ORIGIN);

    ctrl.abort();
    // Slots are released when clients disconnect.
    for (let i = 0; i < 50; i++) {
      const again = await openStream(viewer.cookie);
      if (again.status === 200) {
        await again.body!.cancel();
        return;
      }
      await again.body?.cancel();
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('SSE slots were not released after disconnect');
  });

  it('rate limits /api/v1/admin/* at 300 requests per minute per session', async () => {
    const viewer = await makeUser('VIEWER');
    const other = await makeUser('VIEWER');
    for (let i = 0; i < 300; i++) {
      const r = await app.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie: viewer.cookie } });
      expect(r.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/me',
      headers: { cookie: viewer.cookie, origin: CONSOLE_ORIGIN },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeTruthy();
    expect(limited.headers['access-control-allow-origin']).toBe(CONSOLE_ORIGIN);
    // Other sessions and public routes are unaffected.
    const ok = await app.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie: other.cookie } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  }, 30_000);

  it('Brevo webhook rejects unsigned or wrongly signed requests when a secret is set', async () => {
    const payload = { event: 'delivered', 'message-id': '<none@x>', email: 'a@b.com', id: 1 };
    const unsigned = await app.inject({ method: 'POST', url: '/api/v1/webhooks/brevo', payload });
    expect(unsigned.statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/brevo',
      headers: { 'x-brevo-webhook-secret': 'nope' },
      payload,
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/brevo',
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload,
    });
    expect(ok.statusCode).toBe(200);
  });

  it('dev login exists only with APP_ENV=local + DEV_LOGIN_ENABLED=true', async () => {
    const off = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/dev-login',
      headers: { origin: CONSOLE_ORIGIN },
      payload: { email: 'qa@wangbijib.com' },
    });
    expect(off.statusCode).toBe(404);

    const devApp = await build({ DEV_LOGIN_ENABLED: 'true' });
    try {
      const res = await devApp.inject({
        method: 'POST',
        url: '/api/v1/admin/auth/dev-login',
        headers: { origin: CONSOLE_ORIGIN },
        payload: { email: 'QA@wangbijib.com', role: 'MANAGER' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ email: 'qa@wangbijib.com', role: 'MANAGER', approvalStatus: 'APPROVED' });
      const cookie = String(res.headers['set-cookie']).split(';')[0]!;
      const me = await devApp.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.email).toBe('qa@wangbijib.com');

      // Not in the OpenAPI contract.
      const spec = await devApp.inject({ method: 'GET', url: '/openapi.json' });
      expect(Object.keys(spec.json().paths)).not.toContain('/api/v1/admin/auth/dev-login');
    } finally {
      await devApp.close();
    }
    expect(() => loadEnv({ ...fixtureEnvSource, APP_ENV: 'dev', DEV_LOGIN_ENABLED: 'true' })).toThrow();
  });
});
