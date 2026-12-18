import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailLogs, outboxJobs, telegramChannels, telegramLogs } from '../../infra/db/schema/index.js';
import { ExternalProviderError } from '../../ports/email.port.js';
import { startHarness, type Harness } from '../../test-support/harness.js';
import { enqueueOutboxJob, processOutboxBatch, type OutboxDeps } from './outbox.js';

// Table-driven / burst tests issue hundreds of requests; the 5s default flakes under full-suite load.
vi.setConfig({ testTimeout: 60_000 });

const MIN = 60_000;

// Outbox retry semantics: notification-and-template-policy.md 3.1 (line "모든 외부 알림은 ... outbox_jobs"),
// data-model.md 3.5 `outbox_jobs` (backoff 1m → 2m → 4m … max 1h, max 8 attempts, 4xx → DEAD, DEAD → [배치] alert).
describe('outbox_jobs processing (data-model.md 3.5)', () => {
  let h: Harness;
  let deps: OutboxDeps;

  beforeAll(async () => {
    h = await startHarness({ seed: false, now: '2026-12-24T00:00:00.000Z' });
    deps = { db: h.db, email: h.email, telegram: h.telegram, eventBus: h.eventBus, clock: h.clock };
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(async () => {
    await h.db.delete(outboxJobs);
    await h.db.delete(emailLogs);
    await h.db.delete(telegramLogs);
    await h.db.delete(telegramChannels);
    h.email.sent.length = 0;
    h.telegram.sent.length = 0;
    h.email.failNext = null;
    h.telegram.failNext = null;
    h.clock.set('2026-12-24T00:00:00.000Z');
  });

  async function enqueueEmail(to = 'guest@example.com') {
    return enqueueOutboxJob(h.db, {
      jobType: 'EMAIL_SEND',
      payload: { to, subject: 'Hi', html: '<p>Hi</p>', systemTemplateCode: 'BOOKING_CONFIRMED' },
      nextAttemptAt: h.clock.now(),
    });
  }

  async function job(id: string) {
    const [row] = await h.db.select().from(outboxJobs).where(eq(outboxJobs.id, id));
    return row!;
  }

  it('success marks the job DONE and writes a SENT email_log', async () => {
    const id = await enqueueEmail();
    expect(await processOutboxBatch(deps)).toBe(1);
    const row = await job(id);
    expect(row.status).toBe('DONE');
    expect(row.attempts).toBe(1);
    expect(row.lockedUntil).toBeNull();
    const logs = await h.db.select().from(emailLogs);
    expect(logs).toMatchObject([{ status: 'SENT', recipientEmail: 'guest@example.com' }]);
  });

  it('transient failures back off 1m, 2m, 4m, 8m, 16m, 32m, 60m and go DEAD after 8 attempts with a [배치] alert', async () => {
    await h.db.insert(telegramChannels).values({ code: 'ALERT', chatId: '-100ALERT' });
    const id = await enqueueEmail();
    const expectedBackoffMin = [1, 2, 4, 8, 16, 32, 60];

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      h.email.failNext = new ExternalProviderError('Brevo error 503', 503, false);
      const before = h.clock.now().getTime();
      expect(await processOutboxBatch(deps)).toBe(1);
      const row = await job(id);
      expect(row.attempts).toBe(attempt);
      if (attempt < 8) {
        expect(row.status).toBe('PENDING');
        expect(row.nextAttemptAt.getTime() - before).toBe(expectedBackoffMin[attempt - 1]! * MIN);
        // Not due yet: one second before next_attempt_at nothing is claimed.
        h.clock.set(new Date(row.nextAttemptAt.getTime() - 1000));
        expect(await processOutboxBatch(deps)).toBe(0);
        h.clock.set(row.nextAttemptAt);
      } else {
        expect(row.status).toBe('DEAD');
        expect(row.lastError).toContain('503');
      }
    }

    // DEAD job is never picked up again.
    h.clock.set(new Date(h.clock.now().getTime() + 24 * 60 * MIN));
    expect(await processOutboxBatch(deps)).toBe(0);

    // notification-and-template-policy.md 1.2: outbox DEAD → 시스템알림 fallback (no devChatId) with the [배치] title.
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.telegram.sent[0]!.chatId).toBe('-100ALERT');
    expect(h.telegram.sent[0]!.text.startsWith('[배치] 알림 발송 작업 - 최종 실패')).toBe(true);
    expect(h.telegram.sent[0]!.text).toContain(id);
    const tl = await h.db.select().from(telegramLogs);
    expect(tl).toMatchObject([{ targetType: 'ALERT', eventType: 'OUTBOX_JOB_DEAD', status: 'SENT', reservationId: null }]);
    const failedLogs = await h.db.select().from(emailLogs).where(eq(emailLogs.status, 'FAILED'));
    expect(failedLogs).toHaveLength(8);
  });

  it('a permanent 4xx error goes DEAD on the first attempt; ALERT unset falls back to HQ (policy 1.1 폴백)', async () => {
    await h.db.insert(telegramChannels).values([
      { code: 'HQ', chatId: '-100HQ' },
      { code: 'ALERT', chatId: null },
    ]);
    const id = await enqueueEmail();
    h.email.failNext = new ExternalProviderError('Brevo error 400: invalid email', 400, true);
    await processOutboxBatch(deps);
    const row = await job(id);
    expect(row.status).toBe('DEAD');
    expect(row.attempts).toBe(1);
    expect(h.telegram.sent).toMatchObject([{ chatId: '-100HQ' }]);
    expect(h.telegram.sent[0]!.text.startsWith('[배치] 알림 발송 작업 - 최종 실패')).toBe(true);
    const [tl] = await h.db.select().from(telegramLogs);
    expect(tl).toMatchObject({ targetType: 'ALERT', chatId: '-100HQ', eventType: 'OUTBOX_JOB_DEAD' });
  });

  it('a DEAD TELEGRAM_SEND also raises a [배치] alert; a failing alert is logged once and never re-enqueued', async () => {
    await h.db.insert(telegramChannels).values({ code: 'ALERT', chatId: '-100ALERT' });
    const id = await enqueueOutboxJob(h.db, {
      jobType: 'TELEGRAM_SEND',
      payload: { targetType: 'BRANCH', chatId: '-100BRANCH', eventType: 'BOOKING_CONFIRMED', text: 'x' },
      nextAttemptAt: h.clock.now(),
    });
    h.telegram.failForChatId = '-100BRANCH';
    await processOutboxBatch(deps);
    expect((await job(id)).status).toBe('DEAD');
    expect(h.telegram.sent).toMatchObject([{ chatId: '-100ALERT' }]);
    expect(h.telegram.sent[0]!.text).toContain('작업: TELEGRAM_SEND');

    // Bot broken for the alert chat too: alert failure is recorded, nothing new is queued, nothing throws.
    h.telegram.sent.length = 0;
    const id2 = await enqueueOutboxJob(h.db, {
      jobType: 'TELEGRAM_SEND',
      payload: { targetType: 'BRANCH', chatId: '-100ALERT', eventType: 'BOOKING_CONFIRMED', text: 'y' },
      nextAttemptAt: h.clock.now(),
    });
    h.telegram.failForChatId = '-100ALERT';
    await expect(processOutboxBatch(deps)).resolves.toBe(1);
    expect((await job(id2)).status).toBe('DEAD');
    expect(h.telegram.sent).toHaveLength(0);
    expect(await h.db.select().from(outboxJobs)).toHaveLength(2);
    expect(await processOutboxBatch(deps)).toBe(0);
    const alertLogs = (await h.db.select().from(telegramLogs)).filter((l) => l.targetType === 'ALERT');
    expect(alertLogs.map((l) => l.status)).toEqual(['SENT', 'FAILED']);
    h.telegram.failForChatId = null;
  });

  // notification-and-template-policy.md 1.1: technical alerts go to the DEV chat (TELEGRAM_CHAT_ID_TEST); prod adds [PROD].
  it.each([
    ['dev', ''],
    ['prod', '[PROD] '],
  ])('%s: with devChatId the DEAD alert goes to the DEV chat, not ALERT', async (appEnv, prefix) => {
    await h.db.insert(telegramChannels).values({ code: 'ALERT', chatId: '-100ALERT' });
    const id = await enqueueEmail();
    h.email.failNext = new ExternalProviderError('Brevo error 401', 401, true);
    await processOutboxBatch({ ...deps, devChatId: '-100DEV', appEnv });
    expect((await job(id)).status).toBe('DEAD');
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.telegram.sent[0]).toMatchObject({ chatId: '-100DEV', targetLabel: 'DEV' });
    expect(h.telegram.sent[0]!.text.startsWith(`${prefix}[배치] 알림 발송 작업 - 최종 실패`)).toBe(true);
    expect(await h.db.select().from(telegramLogs)).toMatchObject([
      { targetType: 'DEV', chatId: '-100DEV', eventType: 'OUTBOX_JOB_DEAD', status: 'SENT' },
    ]);
  });

  it('DEAD without any HQ/ALERT channel configured is silent and never throws', async () => {
    const id = await enqueueEmail();
    h.email.failNext = new ExternalProviderError('Brevo error 401', 401, true);
    await expect(processOutboxBatch(deps)).resolves.toBe(1);
    expect((await job(id)).status).toBe('DEAD');
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('a RUNNING claim is held for 120s and reclaimed only after locked_until expires (crash recovery)', async () => {
    const id = await enqueueEmail();
    const now = h.clock.now();
    // Simulate a worker that claimed the job and crashed mid-flight.
    await h.db
      .update(outboxJobs)
      .set({ status: 'RUNNING', attempts: 1, lockedUntil: new Date(now.getTime() + 120_000) })
      .where(eq(outboxJobs.id, id));

    h.clock.set(new Date(now.getTime() + 119_000));
    expect(await processOutboxBatch(deps)).toBe(0);

    h.clock.set(new Date(now.getTime() + 121_000));
    expect(await processOutboxBatch(deps)).toBe(1);
    const row = await job(id);
    expect(row.status).toBe('DONE');
    expect(row.attempts).toBe(2);
    expect(h.email.sent).toHaveLength(1);
  });

  it('concurrent workers never run the same job twice (FOR UPDATE SKIP LOCKED)', async () => {
    for (let i = 0; i < 6; i += 1) await enqueueEmail(`g${i}@example.com`);
    const counts = await Promise.all([processOutboxBatch(deps), processOutboxBatch(deps), processOutboxBatch(deps)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(6);
    expect(h.email.sent.map((m) => m.to).sort()).toEqual(
      ['g0', 'g1', 'g2', 'g3', 'g4', 'g5'].map((g) => `${g}@example.com`),
    );
  });

  it('a slow batch skips a later job another batch reclaimed after its lock ran out, and renews each job it runs', async () => {
    const first = await enqueueOutboxJob(h.db, { jobType: 'PAYMENT_VOID', payload: { n: 1 }, nextAttemptAt: h.clock.now() });
    h.clock.set(new Date(h.clock.now().getTime() + 1000));
    const second = await enqueueOutboxJob(h.db, { jobType: 'PAYMENT_VOID', payload: { n: 2 }, nextAttemptAt: h.clock.now() });
    const ran: string[] = [];
    const slow: OutboxDeps = {
      ...deps,
      paymentJobHandler: async (j) => {
        ran.push(j.id);
        if (j.id !== first) return;
        // The first job outlasts the batch lock and another worker reclaims the second one meanwhile.
        h.clock.set(new Date(h.clock.now().getTime() + 130_000));
        await h.db.update(outboxJobs).set({ lockedUntil: new Date(h.clock.now().getTime() + 120_000) }).where(eq(outboxJobs.id, second));
      },
    };
    expect(await processOutboxBatch(slow)).toBe(2);
    expect(ran).toEqual([first]);
    expect((await job(first)).status).toBe('DONE');
    expect((await job(second)).status).toBe('RUNNING');
  });

  it('enqueue is idempotent on request_key (payment-and-deposit-policy.md "request_key 유니크")', async () => {
    const payload = { to: 'x@example.com', subject: 's', html: 'h' };
    await enqueueOutboxJob(h.db, { jobType: 'EMAIL_SEND', payload, requestKey: 'k-1' });
    await enqueueOutboxJob(h.db, { jobType: 'EMAIL_SEND', payload, requestKey: 'k-1' });
    expect(await h.db.select().from(outboxJobs)).toHaveLength(1);
  });

  it('an unknown job type without a handler is a permanent error → DEAD', async () => {
    const id = await enqueueOutboxJob(h.db, { jobType: 'PAYMENT_VOID', payload: {}, nextAttemptAt: h.clock.now() });
    await processOutboxBatch(deps);
    expect((await job(id)).status).toBe('DEAD');
  });
});
