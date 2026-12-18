import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { runMigrations } from './migrate.js';

// Release 2 (0032) against the state release 1 leaves behind: old columns, PAYPAL_* jobs, old keys and codes.
describe('migration 0032_provider_neutral_contract (PostgreSQL integration)', () => {
  let container: StartedPostgreSqlContainer;
  let database: ReturnType<typeof createDb>;
  let db: Db;
  let statements: string[];

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = createDb(container.getConnectionUri());
    db = database.db;
    await runMigrations(db);
    const file = await readFile(new URL('./migrations/0032_provider_neutral_contract.sql', import.meta.url), 'utf8');
    statements = file.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
  }, 60_000);

  afterAll(async () => {
    await database?.close();
    await container?.stop();
  });

  const one = async <T>(q: ReturnType<typeof sql>) => (await db.execute(q))[0] as T;
  const run0032 = async () => {
    for (const s of statements) await db.execute(sql.raw(s));
  };

  it('renames leftovers, drops the old columns, narrows and validates the CHECKs, and can run again', async () => {
    // Back to the release-1 shape (what prod had before 0032).
    await db.execute(sql.raw(`
      ALTER TABLE reservation_payments ADD COLUMN paypal_fee numeric(10, 2);
      ALTER TABLE branches ADD COLUMN max_advance_days integer NOT NULL DEFAULT 21;
      ALTER TABLE branches ADD CONSTRAINT chk_branches_max_advance_days CHECK (max_advance_days BETWEEN 1 AND 30);
      ALTER TABLE admin_users ADD COLUMN activity_feed_seen_at timestamptz;
      ALTER TABLE outbox_jobs DROP CONSTRAINT chk_outbox_jobs_job_type;
      ALTER TABLE outbox_jobs ADD CONSTRAINT chk_outbox_jobs_job_type CHECK (job_type IN ('PAYMENT_VOID','PAYMENT_CAPTURE','PAYMENT_REFUND','PAYPAL_VOID','PAYPAL_CAPTURE','PAYPAL_REFUND','EMAIL_SEND','TELEGRAM_SEND')) NOT VALID;
      ALTER TABLE email_logs DROP CONSTRAINT chk_email_logs_status;
      ALTER TABLE email_logs ADD CONSTRAINT chk_email_logs_status CHECK (status IN ('QUEUED','SENT','DELIVERED','BOUNCED','FAILED')) NOT VALID;
      UPDATE mail_templates SET system_code = 'LEGACY_DEPOSIT_PENDING' WHERE system_code = 'DEPOSIT_REQUESTED';
    `));
    const id = randomUUID();
    await db.execute(sql`INSERT INTO outbox_jobs (job_type, payload_json, request_key) VALUES
      ('PAYPAL_VOID', '{}', ${`void:${randomUUID()}`}),
      ('EMAIL_SEND', '{}', ${`legacy-deposit-pending:${id}:1797000000000`}),
      ('EMAIL_SEND', '{}', ${`legacy-deposit-pending:${id}`})`);
    await db.execute(sql`INSERT INTO telegram_logs (target_type, chat_id, event_type, status) VALUES ('DEV', '0', 'PAYPAL_AUTH_EXPIRED', 'SENT')`);

    await run0032();
    await run0032();

    expect(await one(sql`SELECT count(*)::int AS n FROM outbox_jobs WHERE job_type LIKE 'PAYPAL_%'`)).toEqual({ n: 0 });
    expect(await one(sql`SELECT count(*)::int AS n FROM outbox_jobs WHERE job_type = 'PAYMENT_VOID'`)).toEqual({ n: 1 });
    const keys = (await db.execute(sql`SELECT request_key FROM outbox_jobs WHERE request_key LIKE ${`%${id}%`} ORDER BY 1`)).map((r) => r.request_key);
    // The staff request is renamed; the bare import-mail key stays.
    expect(keys).toEqual([`deposit-request:${id}:1797000000000`, `legacy-deposit-pending:${id}`]);
    expect(await one(sql`SELECT count(*)::int AS n FROM mail_templates WHERE system_code = 'DEPOSIT_REQUESTED'`)).toEqual({ n: 1 });
    expect(await one(sql`SELECT count(*)::int AS n FROM telegram_logs WHERE event_type = 'PAYMENT_AUTH_EXPIRED'`)).toEqual({ n: 1 });
    expect(
      await one(sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE (table_name, column_name) IN
        (('reservation_payments','paypal_fee'),('branches','max_advance_days'),('admin_users','activity_feed_seen_at'))`),
    ).toEqual({ n: 0 });
    expect(await one(sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conname IN ('chk_branches_booking_cutoff_hours','chk_branches_modify_cutoff_minutes','chk_branches_cancel_cutoff_minutes','chk_branches_max_advance_days')`)).toEqual({ n: 0 });
    const checks = await db.execute(sql`SELECT conname, convalidated FROM pg_constraint WHERE conname IN (
      'chk_outbox_jobs_job_type','chk_outbox_jobs_status','chk_email_logs_status','chk_telegram_logs_target_type','chk_telegram_logs_status',
      'chk_webhook_events_provider','chk_webhook_events_status','chk_reservation_payments_provider','chk_reservation_payments_payment_kind',
      'chk_reservation_payments_status','chk_reservation_payments_capture_reason')`);
    expect(checks).toHaveLength(11);
    expect(checks.every((c) => c.convalidated)).toBe(true);
    await expect(db.execute(sql`INSERT INTO outbox_jobs (job_type, payload_json, request_key) VALUES ('PAYPAL_VOID', '{}', 'x')`)).rejects.toThrow();
  });
});
