import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { eq, sql } from 'drizzle-orm';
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
import { seedMailTemplates } from '../../infra/db/seed-mail-templates.js';
import { adminUsers, branches, mailSignature, mailTemplates } from '../../infra/db/schema/index.js';
import { AppEventBus } from '../../infra/events/event-bus.js';
import { createAdminSession } from '../auth/session.js';
import { loadSystemTemplate } from './service.js';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const COOKIE_NAME = 'wbj_admin_session';
const ASSET = '/api/v1/assets/brand/wangbijib-signature-logo.jpg';
const GMAIL_SRC = 'https://ci3.googleusercontent.com/mail-sig/AIorK4ysRrpHmmhrL7g42rhItAWfq1q1X2xbWpKLEyxe8JeffSu7JxmeRpps2E3ILgKAL0LKMpbzyWgPHibZ';

describe('Shared mail signature + [[signature]] (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let app: App;
  let seedSig: string;
  let convertSql: string;
  const cookies: Record<'ADMIN' | 'MANAGER' | 'VIEWER', string> = { ADMIN: '', MANAGER: '', VIEWER: '' };
  const clock = new FixedClockAdapter('2026-12-05T01:00:00Z');

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const uri = container.getConnectionUri();
    database = createDb(uri);
    db = database.db;
    await runMigrations(db);
    await db.insert(branches).values({ slug: 'jongno', nameI18n: { en: 'Jongno', ko: '왕비집 종로점' }, address: 'Seoul' });
    app = await buildApp({
      env: loadEnv({ ...fixtureEnvSource, NODE_ENV: 'test', DATABASE_URL: uri, CONSOLE_ORIGIN, SESSION_COOKIE_NAME: COOKIE_NAME }),
      db,
      checkDb: async () => true,
      eventBus: new AppEventBus(),
      enableScheduler: false,
      adapters: {
        clock,
        botProtection: new BypassBotProtectionAdapter(),
        oauth: new FakeOAuthAdapter(),
        email: new FakeEmailAdapter(),
        telegram: new FakeTelegramAdapter(),
        payment: new FakePaymentAdapter(),
      },
      logger: false,
    });
    for (const role of ['ADMIN', 'MANAGER', 'VIEWER'] as const) {
      const [u] = await db
        .insert(adminUsers)
        .values({ email: `${role.toLowerCase()}@wangbijib.com`, name: role, role, approvalStatus: 'APPROVED' })
        .returning();
      const { rawToken } = await createAdminSession(db, { userId: u!.id, ip: '127.0.0.1', userAgent: 'vitest', now: clock.now() });
      cookies[role] = `${COOKIE_NAME}=${rawToken}`;
    }
    const file = await readFile(new URL('../../infra/db/migrations/0031_mail_signature.sql', import.meta.url), 'utf8');
    convertSql = file.split('--> statement-breakpoint').find((s) => s.includes('DO $mig$'))!;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
  });

  const signatureRow = async () => (await db.select().from(mailSignature))[0]?.bodyHtml;
  const rerunConversion = async () => db.execute(sql.raw(convertSql));
  const resetSignature = async () => db.delete(mailSignature);

  it('fresh migrate seeds the seed signature with the API-hosted logo; the seed manual template uses [[signature]]', async () => {
    seedSig = (await signatureRow())!;
    expect(seedSig).toContain(`src="${ASSET}"`);
    expect(seedSig).not.toContain('googleusercontent');
    expect(await seedMailTemplates(db, { includeStaff: true })).toBe(1);
    const [manual] = await db.select().from(mailTemplates).where(eq(mailTemplates.name, '지점 변경 문의'));
    expect(manual!.bodyHtml).toContain('<div>\n[[signature]]\n</div>');
    expect(manual!.bodyHtml).not.toContain('mail-sig/');
    await db.delete(mailTemplates).where(eq(mailTemplates.id, manual!.id));
  });

  it('serves the logo like the other brand assets', async () => {
    const res = await app.inject({ method: 'GET', url: ASSET });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('public, max-age=86400');
  });

  it('migration replaces only the signature block, keeps edited body text, and is idempotent', async () => {
    const legacyBlock = seedSig.replace(ASSET, GMAIL_SRC);
    const body = `<p>Owner-edited greeting for [[customer_name]]</p>\n<div>\n${legacyBlock}\n</div><p>after</p>`;
    const [row] = await db
      .insert(mailTemplates)
      .values({ name: 'Edited body', subject: 's', bodyHtml: body, requiresAltBranch: false })
      .returning();
    await resetSignature();
    await rerunConversion();
    const after = async () => (await db.select().from(mailTemplates).where(eq(mailTemplates.id, row!.id)))[0]!.bodyHtml;
    expect(await after()).toBe('<p>Owner-edited greeting for [[customer_name]]</p>\n<div>\n[[signature]]\n</div><p>after</p>');
    // The block equals the seed's (after the logo move): the seed rule fires.
    expect(await signatureRow()).toBe(seedSig);

    await rerunConversion();
    expect(await after()).toBe('<p>Owner-edited greeting for [[customer_name]]</p>\n<div>\n[[signature]]\n</div><p>after</p>');
    expect(await signatureRow()).toBe(seedSig);
    await db.delete(mailTemplates).where(eq(mailTemplates.id, row!.id));
  });

  it('one owner-edited signature becomes the shared signature; blocks it cannot bound are left alone', async () => {
    const editedBlock = seedSig.replace(ASSET, 'https://ci5.googleusercontent.com/mail-sig/OTHER').replace('070-4533-7028', '02-000-0000');
    const [edited] = await db
      .insert(mailTemplates)
      .values({ name: 'Edited sig', subject: 's', bodyHtml: `<p>hi</p>${editedBlock}`, requiresAltBranch: false })
      .returning();
    const nested = `<p>x</p><table><tr><td><table><tr><td><img src="${GMAIL_SRC}"></td></tr></table></td></tr></table>`;
    const [skipped] = await db
      .insert(mailTemplates)
      .values({ name: 'Nested', subject: 's', bodyHtml: nested, requiresAltBranch: false })
      .returning();
    await resetSignature();
    await rerunConversion();
    const sig = (await signatureRow())!;
    expect(sig).toContain('02-000-0000');
    expect(sig).toContain(`src="${ASSET}"`);
    const bodies = new Map((await db.select().from(mailTemplates)).map((t) => [t.id, t.bodyHtml]));
    expect(bodies.get(edited!.id)).toBe('<p>hi</p>[[signature]]');
    expect(bodies.get(skipped!.id)).toBe(nested);
    await db.delete(mailTemplates).where(eq(mailTemplates.id, edited!.id));
    await db.delete(mailTemplates).where(eq(mailTemplates.id, skipped!.id));
  });

  it('GET is VIEWER+, PUT is ADMIN only and sanitized', async () => {
    const put = (cookie: string, bodyHtml: string) =>
      app.inject({ method: 'PUT', url: '/api/v1/admin/mail-signature', headers: { cookie, origin: CONSOLE_ORIGIN }, payload: { bodyHtml } });
    const get = await app.inject({ method: 'GET', url: '/api/v1/admin/mail-signature', headers: { cookie: cookies.VIEWER } });
    expect(get.statusCode).toBe(200);
    expect(get.json().data.bodyHtml).toContain('Wangbijib');
    expect((await put(cookies.MANAGER, '<p>x</p>')).statusCode).toBe(403);
    expect((await put(cookies.VIEWER, '<p>x</p>')).statusCode).toBe(403);
    const saved = await put(cookies.ADMIN, `<p>[[branch_name_en]] team</p><img src="${ASSET}" onerror="alert(1)"><script>x</script>`);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data.bodyHtml).toBe(`<p>[[branch_name_en]] team</p><img src="${ASSET}" />`);
    expect(saved.json().data.updatedAt).toEqual(expect.any(String));
  });

  it('[[signature]] inserts the signature as plain HTML (no variables, no data-if) in previews and loaded automatic templates, with an absolute logo URL', async () => {
    // The sample branch has no promotion, so a processed data-if="promo" would drop the paragraph.
    const sig = `<p>[[branch_name_en]] team</p><p data-if="promo">kept</p><img src="${ASSET}" />`;
    await db.update(mailSignature).set({ bodyHtml: sig });
    const absolute = sig.replace(`src="${ASSET}"`, 'src="http://localhost:3000/api/v1/assets/brand/wangbijib-signature-logo.jpg"');
    const preview = async (payload: object) =>
      (await app.inject({ method: 'POST', url: '/api/v1/admin/mail-templates/preview', headers: { cookie: cookies.VIEWER, origin: CONSOLE_ORIGIN }, payload })).json().data as { subject: string; html: string };
    const manual = await preview({ subject: 'Hi [[signature]]', bodyHtml: '<p>[[branch_name_en]]</p>[[signature]]' });
    expect(manual.subject).toBe('Hi ');
    expect(manual.html).toContain(`<p>Jongno</p>${absolute}`);

    const auto = await preview({ subject: 's', bodyHtml: '<p>Auto</p>[[signature]]', systemCode: 'VISIT_REMINDER' });
    expect(auto.html).toContain(`<p>Auto</p>${absolute}`);

    await db.update(mailTemplates).set({ bodyHtml: '<p>R</p>[[SIGNATURE]]' }).where(eq(mailTemplates.systemCode, 'VISIT_REMINDER'));
    const loaded = await loadSystemTemplate(db, 'VISIT_REMINDER');
    expect(loaded).toMatchObject({ bodyHtml: '<p>R</p>[[SIGNATURE]]', signatureHtml: absolute });
  });
});
