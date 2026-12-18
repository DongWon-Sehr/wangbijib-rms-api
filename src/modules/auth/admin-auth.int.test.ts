import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClockAdapter } from '../../adapters/fakes/clock.fake.js';
import { FakeOAuthAdapter } from '../../adapters/oauth/oauth.adapter.js';
import { FakeTelegramAdapter } from '../../adapters/telegram/telegram.adapter.js';
import { buildApp, type App } from '../../app.js';
import { loadEnv } from '../../config/env.js';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { createDb, type Db } from '../../infra/db/client.js';
import { runMigrations } from '../../infra/db/migrate.js';
import {
  adminUsers,
  branches,
  telegramChannels,
  telegramLogs,
  userBranchPermissions,
} from '../../infra/db/schema/index.js';
import { sanitizeChanges } from '../audit/activity-log.js';
import { seedDatabase } from '../branches/seed.js';
import { assertBranchAccess, hasRole } from './guard.js';
import { maskEmail, maskGuestName, maskPhone } from './pii-masking.js';

function extractCookiePair(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found in Set-Cookie`);
  return found.split(';')[0]!;
}

describe('Admin OAuth, sessions, RBAC & PII masking (PostgreSQL integration)', () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let clock: FixedClockAdapter;
  let oauth: FakeOAuthAdapter;
  const telegram = new FakeTelegramAdapter();

  const googleRedirect = 'http://localhost:5174/auth/callback/google';
  const kakaoRedirect = 'http://localhost:5174/auth/callback/kakao';
  const env = loadEnv({
    ...fixtureEnvSource,
    BOOTSTRAP_ADMIN_EMAIL: 'owner@wangbijib.com',
    GOOGLE_REDIRECT_URI: googleRedirect,
    KAKAO_REDIRECT_URI: kakaoRedirect,
  });

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    await seedDatabase(db, null);

    clock = new FixedClockAdapter('2026-12-24T00:00:00.000Z');
    oauth = new FakeOAuthAdapter({ google: googleRedirect, kakao: kakaoRedirect });
    app = await buildApp({
      env,
      db,
      checkDb: database.ping,
      adapters: { clock, oauth, telegram },
      logger: false,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await database?.close().catch(() => {});
    await container?.stop();
  });

  async function startOAuth(provider: 'google' | 'kakao', redirectUri: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/auth/oauth/${provider}/start?redirectUri=${encodeURIComponent(redirectUri)}`,
    });
    expect(res.statusCode).toBe(200);
    const state = res.json().data.state as string;
    const stateCookie = extractCookiePair(
      res.headers['set-cookie'],
      `${env.SESSION_COOKIE_NAME}_oauth_state`,
    );
    return { state, stateCookie, authorizeUrl: res.json().data.authorizeUrl as string };
  }

  it('rejects non-whitelisted redirectUri on OAuth start and state mismatch on callback', async () => {
    const badStart = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/oauth/google/start?redirectUri=https://evil.example.com/cb',
    });
    expect(badStart.statusCode).toBe(400);
    expect(badStart.json().error.code).toBe('INVALID_REDIRECT_URI');

    const { state } = await startOAuth('google', googleRedirect);
    const missingCookie = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/google',
      payload: { code: 'any-code', redirectUri: googleRedirect, state },
    });
    expect(missingCookie.statusCode).toBe(400);
    expect(missingCookie.json().error.code).toBe('INVALID_OAUTH_STATE');
  });

  it('auto-approves BOOTSTRAP_ADMIN_EMAIL, issues HttpOnly session cookie, enforces CSRF on logout', async () => {
    oauth.registerCode('code-owner', {
      provider: 'google',
      providerUserId: 'google-owner-1',
      email: 'owner@wangbijib.com',
      emailVerified: true,
      name: 'Wangbijib Owner',
    });

    const { state, stateCookie } = await startOAuth('google', googleRedirect);
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/google',
      headers: { cookie: stateCookie },
      payload: { code: 'code-owner', redirectUri: googleRedirect, state },
    });
    expect(loginRes.statusCode).toBe(200);
    const body = loginRes.json().data;
    expect(body.role).toBe('ADMIN');
    expect(body.approvalStatus).toBe('APPROVED');
    expect(body.branchIds.length).toBeGreaterThanOrEqual(9);
    expect(body.isSuperAdmin).toBe(true); // bootstrap account is stored as super admin

    const sidCookie = extractCookiePair(loginRes.headers['set-cookie'], env.SESSION_COOKIE_NAME);
    const rawSid = ([] as string[])
      .concat(loginRes.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith(`${env.SESSION_COOKIE_NAME}=`))!;
    expect(rawSid).toContain('HttpOnly');
    expect(rawSid).toContain('SameSite=Lax');
    expect(rawSid).toContain(`Max-Age=${30 * 24 * 60 * 60}`);

    // /me succeeds with session cookie
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/me',
      headers: { cookie: sidCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().data.email).toBe('owner@wangbijib.com');

    // Name (nickname) change: trimmed, empty rejected, CSRF-guarded
    const rename = (name: string, origin = true) =>
      app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/auth/me',
        headers: { cookie: sidCookie, ...(origin ? { origin: env.CONSOLE_ORIGIN } : {}) },
        payload: { name },
      });
    expect((await rename('Owner Nick', false)).statusCode).toBe(403);
    expect((await rename('   ')).statusCode).toBe(400);
    const renamed = await rename('  Owner Nick  ');
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.name).toBe('Owner Nick');
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie: sidCookie } })).json().data.name,
    ).toBe('Owner Nick');

    // Logout without Origin is blocked by CSRF guard
    const badLogout = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/logout',
      headers: { cookie: sidCookie },
    });
    expect(badLogout.statusCode).toBe(403);
    expect(badLogout.json().error.code).toBe('CSRF_ORIGIN_REQUIRED');

    // Logout with valid CONSOLE_ORIGIN revokes session
    const okLogout = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/logout',
      headers: { cookie: sidCookie, origin: env.CONSOLE_ORIGIN },
    });
    expect(okLogout.statusCode).toBe(200);
    expect(okLogout.json().data.loggedOut).toBe(true);

    // Revoked session is rejected on /me
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/me',
      headers: { cookie: sidCookie },
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it('creates PENDING accounts for new staff, supports Kakao null email, and enforces REJECTED/DISABLED', async () => {
    oauth.registerCode('code-kakao-staff', {
      provider: 'kakao',
      providerUserId: 'kakao-9999',
      email: null,
      emailVerified: false,
      name: '종로점 매니저',
    });

    await db.update(telegramChannels).set({ chatId: '-100alert' }).where(eq(telegramChannels.code, 'ALERT'));
    const start1 = await startOAuth('kakao', kakaoRedirect);
    const pendingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/kakao',
      headers: { cookie: start1.stateCookie },
      payload: { code: 'code-kakao-staff', redirectUri: kakaoRedirect, state: start1.state },
    });
    expect(pendingRes.statusCode).toBe(403);
    expect(pendingRes.json().error.code).toBe('ACCOUNT_PENDING_APPROVAL');
    // N20: [어드민] alert on a new pending signup, logged as USER_SIGNUP_PENDING.
    const alert = telegram.sent.find((m) => m.text.startsWith('[어드민] 가입 신청 - 승인대기'));
    expect(alert).toMatchObject({ chatId: '-100alert' });
    expect(alert!.text).toContain('종로점 매니저');
    // HTML mode; the local http console origin gets the plain-text instruction instead of a link.
    expect(alert!.parseMode).toBe('HTML');
    expect(alert!.text).not.toContain('<a');
    expect(alert!.text).toContain('콘솔 설정 &gt; 사용자에서 승인·거절해 주세요.');
    const tLogs = await db.select().from(telegramLogs).where(eq(telegramLogs.eventType, 'USER_SIGNUP_PENDING'));
    expect(tLogs).toHaveLength(1);

    // Approve user as MANAGER assigned to jongno branch
    const [jongno] = await db.select().from(branches).where(eq(branches.slug, 'jongno')).limit(1);
    const [staff] = await db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.name, '종로점 매니저'))
      .limit(1);
    expect(staff?.email).toBeNull();

    await db
      .update(adminUsers)
      .set({ approvalStatus: 'APPROVED', role: 'MANAGER' })
      .where(eq(adminUsers.id, staff!.id));
    await db.insert(userBranchPermissions).values({ userId: staff!.id, branchId: jongno!.id });

    const start2 = await startOAuth('kakao', kakaoRedirect);
    const approvedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/kakao',
      headers: { cookie: start2.stateCookie },
      payload: { code: 'code-kakao-staff', redirectUri: kakaoRedirect, state: start2.state },
    });
    expect(approvedRes.statusCode).toBe(200);
    expect(approvedRes.json().data.role).toBe('MANAGER');
    expect(approvedRes.json().data.email).toBeNull();
    expect(approvedRes.json().data.branchIds).toEqual([jongno!.id]);

    // Disable account -> login blocked with ACCOUNT_DISABLED
    await db
      .update(adminUsers)
      .set({ approvalStatus: 'DISABLED' })
      .where(eq(adminUsers.id, staff!.id));
    const start3 = await startOAuth('kakao', kakaoRedirect);
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/kakao',
      headers: { cookie: start3.stateCookie },
      payload: { code: 'code-kakao-staff', redirectUri: kakaoRedirect, state: start3.state },
    });
    expect(disabledRes.statusCode).toBe(403);
    expect(disabledRes.json().error.code).toBe('ACCOUNT_DISABLED');
  });

  it('enforces RBAC role rank, branch access, audit sanitization, and PII masking helpers', () => {
    expect(hasRole('ADMIN', 'MANAGER')).toBe(true);
    expect(hasRole('MANAGER', 'ADMIN')).toBe(false);
    expect(hasRole('VIEWER', 'VIEWER')).toBe(true);

    const manager = {
      sessionId: 's',
      id: 'u',
      email: 'm@w.com',
      name: 'M',
      role: 'MANAGER' as const,
      approvalStatus: 'APPROVED' as const,
      providers: ['google' as const],
      branchIds: ['b1'],
    };
    expect(() => assertBranchAccess(manager, 'b1')).not.toThrow();
    expect(() => assertBranchAccess(manager, 'b2')).toThrow(/forbidden/i);

    const clean = sanitizeChanges({
      pax: { before: 2, after: 4 },
      manageToken: 'secret',
      nested: { cookie: 'x', ok: true },
    });
    expect(clean).toEqual({ pax: { before: 2, after: 4 }, nested: { ok: true } });

    expect(maskEmail('john.doe@gmail.com')).toBe('jo******@gmail.com');
    expect(maskPhone('+821012345678')).toBe('+82******5678');
    expect(maskGuestName('John Doe')).toBe('J*** D**');
  });
});
