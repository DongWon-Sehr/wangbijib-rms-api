-- api 1.4.0 = release 1 of the provider-neutral rename (data-model.md 10). Additive only: a 1.3.0 container still serving
-- during the deploy, or restored by the /health rollback, keeps working. Release 2 (0032) drops what this keeps.
-- Not here on purpose: the DROP of branches.booking_cutoff_hours/modify_cutoff_minutes/cancel_cutoff_minutes/
-- max_advance_days (+ their CHECKs) and admin_users.activity_feed_seen_at. The Drizzle schema no longer has them; 1.3.0 still reads them.
-- Every statement can run again (IF NOT EXISTS, DROP ... IF EXISTS before ADD, backfill only where empty).

-- PG fee under a provider-neutral name. 1.4.0 reads and writes only provider_fee (paypal_fee is out of its Drizzle schema, so
-- release 2 can drop it with 1.4.0 as the rollback image). A 1.3.0 container still writes paypal_fee during the deploy
-- overlap or after a rollback: release 2 backfills again before the DROP.
ALTER TABLE "reservation_payments" ADD COLUMN IF NOT EXISTS "provider_fee" numeric(10, 2);--> statement-breakpoint
UPDATE "reservation_payments" SET "provider_fee" = "paypal_fee" WHERE "provider_fee" IS NULL AND "paypal_fee" IS NOT NULL;--> statement-breakpoint

-- Reservation deletes (retention) cascade to reservation_reads, whose PK leads with user_id. Plain CREATE INDEX: the
-- table is small and the migrator runs inside a transaction (CONCURRENTLY is not allowed there).
CREATE INDEX IF NOT EXISTS "idx_reservation_reads_reservation" ON "reservation_reads" USING btree ("reservation_id");--> statement-breakpoint

-- Value lists the code already enforces, now in the DB too. NOT VALID only: new and updated rows are checked from now on,
-- existing rows are not, so an unexpected legacy value in prod cannot fail this migration (and block the deploy).
-- Release 2 runs VALIDATE CONSTRAINT after a read-only SELECT DISTINCT check of these columns on prod.
-- outbox_jobs.job_type allows both spellings until release 2 renames the rows and narrows it.
ALTER TABLE "email_logs" DROP CONSTRAINT IF EXISTS "chk_email_logs_status";--> statement-breakpoint
ALTER TABLE "email_logs" ADD CONSTRAINT "chk_email_logs_status" CHECK ("email_logs"."status" IN ('QUEUED', 'SENT', 'DELIVERED', 'BOUNCED', 'FAILED')) NOT VALID;--> statement-breakpoint
ALTER TABLE "outbox_jobs" DROP CONSTRAINT IF EXISTS "chk_outbox_jobs_job_type";--> statement-breakpoint
ALTER TABLE "outbox_jobs" ADD CONSTRAINT "chk_outbox_jobs_job_type" CHECK ("outbox_jobs"."job_type" IN ('PAYMENT_VOID', 'PAYMENT_CAPTURE', 'PAYMENT_REFUND', 'PAYPAL_VOID', 'PAYPAL_CAPTURE', 'PAYPAL_REFUND', 'EMAIL_SEND', 'TELEGRAM_SEND')) NOT VALID;--> statement-breakpoint
ALTER TABLE "outbox_jobs" DROP CONSTRAINT IF EXISTS "chk_outbox_jobs_status";--> statement-breakpoint
ALTER TABLE "outbox_jobs" ADD CONSTRAINT "chk_outbox_jobs_status" CHECK ("outbox_jobs"."status" IN ('PENDING', 'RUNNING', 'DONE', 'DEAD')) NOT VALID;--> statement-breakpoint
ALTER TABLE "telegram_logs" DROP CONSTRAINT IF EXISTS "chk_telegram_logs_target_type";--> statement-breakpoint
ALTER TABLE "telegram_logs" ADD CONSTRAINT "chk_telegram_logs_target_type" CHECK ("telegram_logs"."target_type" IN ('BRANCH', 'HQ', 'ALERT', 'DEV')) NOT VALID;--> statement-breakpoint
ALTER TABLE "telegram_logs" DROP CONSTRAINT IF EXISTS "chk_telegram_logs_status";--> statement-breakpoint
ALTER TABLE "telegram_logs" ADD CONSTRAINT "chk_telegram_logs_status" CHECK ("telegram_logs"."status" IN ('SENT', 'FAILED', 'SKIPPED')) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT IF EXISTS "chk_webhook_events_provider";--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "chk_webhook_events_provider" CHECK ("webhook_events"."provider" IN ('paypal', 'stripe', 'brevo')) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT IF EXISTS "chk_webhook_events_status";--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "chk_webhook_events_status" CHECK ("webhook_events"."status" IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')) NOT VALID;--> statement-breakpoint
ALTER TABLE "reservation_payments" DROP CONSTRAINT IF EXISTS "chk_reservation_payments_provider";--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD CONSTRAINT "chk_reservation_payments_provider" CHECK ("reservation_payments"."provider" IN ('paypal', 'stripe', 'legacy_squarespace')) NOT VALID;--> statement-breakpoint
ALTER TABLE "reservation_payments" DROP CONSTRAINT IF EXISTS "chk_reservation_payments_payment_kind";--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD CONSTRAINT "chk_reservation_payments_payment_kind" CHECK ("reservation_payments"."payment_kind" IN ('INITIAL', 'INCREMENTAL')) NOT VALID;--> statement-breakpoint
ALTER TABLE "reservation_payments" DROP CONSTRAINT IF EXISTS "chk_reservation_payments_status";--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD CONSTRAINT "chk_reservation_payments_status" CHECK ("reservation_payments"."status" IN ('CREATED', 'AUTHORIZED', 'CAPTURED', 'VOIDED', 'EXPIRED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'FAILED', 'CAPTURE_DECLINED', 'VOID_PENDING', 'CARD_SAVED')) NOT VALID;--> statement-breakpoint
ALTER TABLE "reservation_payments" DROP CONSTRAINT IF EXISTS "chk_reservation_payments_capture_reason";--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD CONSTRAINT "chk_reservation_payments_capture_reason" CHECK ("reservation_payments"."capture_reason" IS NULL OR "reservation_payments"."capture_reason" IN ('NO_SHOW', 'LATE_CANCEL_50', 'LATE_CANCEL_100', 'ADMIN_MANUAL')) NOT VALID;
