import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixtureEnvSource } from '../../config/fixture-env.js';
import { branches, emailLogs, outboxJobs, reservations, telegramChannels } from '../../infra/db/schema/index.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import {
  bookingSession,
  createAdmin,
  sessionCookie,
  startHarness,
  waitForOutboxIdle,
  type Harness,
} from '../../test-support/harness.js';
import { enqueueOutboxJob, processOutboxBatch, type OutboxDeps } from './outbox.js';

// Each admin create needs its own guest: one upcoming active reservation per email/phone.
let phoneSeq = 1000;
const uniquePhone = () => `+1415555${phoneSeq++}`;

vi.setConfig({ testTimeout: 60_000 });

// notification-and-template-policy.md 3.1: reservation mail/Telegram outbox rows commit or roll back
// together with the reservation change (transactional outbox).
describe('transactional outbox for reservation notifications', () => {
  let h: Harness;
  let deps: OutboxDeps;
  let cookie: string;
  let plainAdminCookie: string;
  let viewerCookie: string;
  const branchId = 'f6a0f993-6641-4753-b5f9-25af364ce1ed'; // seeded jongno
  const origin = fixtureEnvSource.CONSOLE_ORIGIN!;

  beforeAll(async () => {
    h = await startHarness({ now: '2026-12-20T00:00:00.000Z', env: { BOOTSTRAP_ADMIN_EMAIL: 'owner@wangbijib.test' } });
    deps = { db: h.db, email: h.email, telegram: h.telegram, eventBus: h.eventBus, clock: h.clock };
    await h.db.update(branches).set({ telegramChatId: '-100jongno' }).where(eq(branches.id, branchId));
    await h.db
      .insert(telegramChannels)
      .values({ code: 'HQ', chatId: '-100hq' })
      .onConflictDoUpdate({ target: telegramChannels.code, set: { chatId: '-100hq' } });
    cookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true)); // super admin sees raw logs
    plainAdminCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN'));
    viewerCookie = await sessionCookie(h, await createAdmin(h, 'VIEWER', [branchId]));
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  // Drain the outbox and wait out the fire-and-forget post-commit trigger so later assertions are deterministic.
  // The loop alone returns while that trigger's batch still holds claimed rows; a fake-provider failNext set after
  // it then fails the earlier reservation mail instead of the intended one.
  async function drain() {
    // New jobs default to the DB's real now(); once real time passes the fake clock they would never be due.
    await h.db
      .update(outboxJobs)
      .set({ nextAttemptAt: h.clock.now() })
      .where(and(eq(outboxJobs.status, 'PENDING'), eq(outboxJobs.attempts, 0)));
    while ((await processOutboxBatch(deps)) > 0);
    await waitForOutboxIdle(h.db, h.clock);
  }

  // Makes every TELEGRAM_SEND insert fail, so the domain transaction aborts after the EMAIL_SEND row was written.
  async function withFailingTelegramInsert(fn: () => Promise<void>) {
    await h.db.execute(sql`
      CREATE OR REPLACE FUNCTION test_fail_telegram_outbox() RETURNS trigger AS $$
      BEGIN
        IF NEW.job_type = 'TELEGRAM_SEND' THEN RAISE EXCEPTION 'simulated outbox failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await h.db.execute(sql`
      CREATE TRIGGER test_fail_telegram_outbox BEFORE INSERT ON outbox_jobs
      FOR EACH ROW EXECUTE FUNCTION test_fail_telegram_outbox()`);
    try {
      await fn();
    } finally {
      await h.db.execute(sql`DROP TRIGGER test_fail_telegram_outbox ON outbox_jobs`);
    }
  }

  async function adminCreate(guestEmail: string, extra: Record<string, unknown> = {}) {
    return h.app.inject({
      method: 'POST',
      url: '/api/v1/admin/reservations',
      headers: { cookie, origin, 'idempotency-key': randomUUID() },
      payload: {
        branchId,
        reservedDate: '2026-12-27',
        slotTime: '18:00',
        pax: 2,
        guestName: 'Outbox Guest',
        guestEmail,
        guestPhone: uniquePhone(),
        allowOverbooking: true,
        reason: 'test',
        ...extra,
      },
    });
  }

  const jobsFor = (reservationId: string) =>
    h.db.select().from(outboxJobs).where(eq(outboxJobs.reservationId, reservationId));

  it('admin create commits the reservation together with its mail + Telegram outbox rows', async () => {
    const res = await adminCreate('commit@example.com');
    expect(res.statusCode).toBe(201);
    const jobs = await jobsFor(res.json().data.id);
    expect(jobs.map((j) => j.jobType).sort()).toEqual(['EMAIL_SEND', 'TELEGRAM_SEND', 'TELEGRAM_SEND']);
    await drain();
  });

  it('automatic mail has no language concept: a legacy locale field is ignored and the English copy is sent (policy 4.1)', async () => {
    const res = await adminCreate('ko-guest@example.com', { locale: 'ko' });
    expect(res.statusCode).toBe(201);
    const mail = (await jobsFor(res.json().data.id)).find((j) => j.jobType === 'EMAIL_SEND')!;
    const payload = mail.payloadJson as { subject: string; html: string };
    expect(payload.subject.startsWith('[Wangbijib] Reservation Confirmed')).toBe(true);
    expect(payload.html).not.toContain('lang=');
    await drain();
  });

  it('admin create rolls back: no reservation and no outbox rows when the outbox insert fails', async () => {
    await withFailingTelegramInsert(async () => {
      const res = await adminCreate('rollback-create@example.com');
      expect(res.statusCode).toBe(500);
    });
    const rows = await h.db
      .select()
      .from(reservations)
      .where(eq(reservations.guestEmail, 'rollback-create@example.com'));
    expect(rows).toHaveLength(0);
    const orphan = await h.db.execute(sql`
      SELECT 1 FROM outbox_jobs WHERE payload_json->>'to' = 'rollback-create@example.com'`);
    expect([...orphan]).toHaveLength(0);
  });

  it('admin cancel rolls back the status change and the already-written BOOKING_CANCELLED mail row', async () => {
    const created = await adminCreate('rollback-cancel@example.com');
    const id = created.json().data.id as string;
    await drain();
    const before = (await jobsFor(id)).length;

    await withFailingTelegramInsert(async () => {
      const res = await h.app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/reservations/${id}/status`,
        headers: { cookie, origin },
        payload: { version: 1, status: 'CANCELLED' },
      });
      expect(res.statusCode).toBe(500);
    });
    const [row] = await h.db.select().from(reservations).where(eq(reservations.id, id));
    expect(row!.status).toBe('CONFIRMED');
    expect(await jobsFor(id)).toHaveLength(before);

    // Without the fault the same cancel commits with its notifications.
    const ok = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reservations/${id}/status`,
      headers: { cookie, origin },
      payload: { version: 1, status: 'CANCELLED' },
    });
    expect(ok.statusCode).toBe(200);
    const cancelMail = (await jobsFor(id)).filter(
      (j) => (j.payloadJson as { systemTemplateCode?: string }).systemTemplateCode === 'BOOKING_CANCELLED',
    );
    expect(cancelMail).toHaveLength(1);
    await drain();
  });

  it('public create rolls back the reservation when its notification enqueue fails', async () => {
    const guestEmail = 'rollback-public@example.com';
    const sess = await bookingSession(h, '10.77.0.1');
    await withFailingTelegramInsert(async () => {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/public/reservations',
        remoteAddress: '10.77.0.2',
        headers: { 'x-booking-session': sess, 'idempotency-key': randomUUID() },
        payload: {
          branchSlug: 'jongno',
          reservedDate: '2026-12-28',
          slotTime: '18:00',
          pax: 2,
          guestName: 'Public Rollback',
          guestEmail,
          guestPhone: '+14155550999',
          policyAgreed: true,
          policyVersion: '2026-12-v1',
          turnstileToken: 'ok',
        },
      });
      expect(res.statusCode).toBe(500);
    });
    const rows = await h.db.select().from(reservations).where(eq(reservations.guestEmail, guestEmail));
    expect(rows).toHaveLength(0);
  });

  it('email_logs keep the full provider error (8KB cap + marker) and detail exposes providerMessageId', async () => {
    const created = await adminCreate('logs@example.com');
    const id = created.json().data.id as string;
    await drain();

    const long = `Brevo error 400: ${'x'.repeat(9000)}`;
    h.email.failNext = new ExternalProviderError(long, 400, true);
    await enqueueOutboxJob(h.db, {
      jobType: 'EMAIL_SEND',
      reservationId: id,
      payload: { to: 'logs@example.com', subject: 'S', html: '<p>x</p>', systemTemplateCode: 'BOOKING_MODIFIED' },
    });
    await drain();

    const [failed] = await h.db
      .select()
      .from(emailLogs)
      .where(and(eq(emailLogs.reservationId, id), eq(emailLogs.status, 'FAILED')));
    expect(failed!.systemTemplateCode).toBe('BOOKING_MODIFIED');
    expect(failed!.errorMessage!.startsWith(long.slice(0, 8192))).toBe(true);
    expect(failed!.errorMessage!.endsWith(`…[truncated ${long.length - 8192} chars]`)).toBe(true);
    const [dead] = await h.db
      .select()
      .from(outboxJobs)
      .where(and(eq(outboxJobs.reservationId, id), eq(outboxJobs.status, 'DEAD')));
    expect(dead!.lastError).toBe(failed!.errorMessage);

    const detail = await h.app.inject({
      method: 'GET',
      url: `/api/v1/admin/reservations/${id}`,
      headers: { cookie, origin },
    });
    expect(detail.statusCode).toBe(200);
    const logs = detail.json().data.emailLogs as Array<Record<string, unknown>>;
    const sent = logs.find((l) => l.status === 'SENT');
    expect(sent!.providerMessageId).toMatch(/^fake-msg-/);
    const failedLog = logs.find((l) => l.status === 'FAILED');
    expect(failedLog!.providerMessageId).toBeNull();
    expect(failedLog!.errorMessage).toBe(failed!.errorMessage);
    expect(detail.json().data.lastEmailSentAt).toEqual(expect.any(String));

    expect(detail.json().data.telegramLogs.length).toBeGreaterThan(0);
    expect(sent!.recipientEmail).toBe('logs@example.com');

    // Other roles (non-super ADMIN, VIEWER): mail log summary only, no detail fields, no Telegram logs.
    const summaryKeys = ['altBranchId', 'bouncedAt', 'createdAt', 'id', 'sentAt', 'status', 'systemTemplateCode', 'templateId'];
    for (const c of [plainAdminCookie, viewerCookie]) {
      const res = await h.app.inject({ method: 'GET', url: `/api/v1/admin/reservations/${id}`, headers: { cookie: c, origin } });
      expect(res.statusCode).toBe(200);
      const d = res.json().data;
      expect(d).toMatchObject({ telegramLogs: [], lastEmailSentAt: detail.json().data.lastEmailSentAt });
      expect(d.emailLogs).toHaveLength(logs.length);
      for (const l of d.emailLogs as Array<Record<string, unknown>>) expect(Object.keys(l).sort()).toEqual(summaryKeys);
      expect(d.emailLogs.find((l: { status: string }) => l.status === 'FAILED')).toMatchObject({ systemTemplateCode: 'BOOKING_MODIFIED' });
      expect(JSON.stringify(d.emailLogs)).not.toContain('logs@example.com');
      expect(res.body).not.toContain('Brevo error 400');
    }
  });
});
