-- api 1.4.1 = release 2 of the provider-neutral rename (data-model.md 10). Run after the read-only prod pre-check
-- (2026.12.18: every value of the 11 CHECK columns was in its list). Every statement can run again. Accepted trade-off:
-- a rollback to the release-1 image (1.4.0) needs a manual fix (it writes PAYPAL_* job types, which the narrowed CHECK
-- below refuses), and 1.4.0 containers still serving during the deploy overlap get the same refusal for a deposit
-- action (rolled back, staff retries).
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "chk_branches_booking_cutoff_hours";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "chk_branches_modify_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "chk_branches_cancel_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "chk_branches_max_advance_days";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN IF EXISTS "booking_cutoff_hours";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN IF EXISTS "modify_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN IF EXISTS "cancel_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN IF EXISTS "max_advance_days";--> statement-breakpoint
ALTER TABLE "admin_users" DROP COLUMN IF EXISTS "activity_feed_seen_at";--> statement-breakpoint
-- Fees a 1.3.0 container wrote into paypal_fee after the 0030 backfill (deploy overlap or rollback).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'reservation_payments' AND column_name = 'paypal_fee') THEN
    UPDATE "reservation_payments" SET "provider_fee" = "paypal_fee" WHERE "provider_fee" IS NULL AND "paypal_fee" IS NOT NULL;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "reservation_payments" DROP COLUMN IF EXISTS "paypal_fee";--> statement-breakpoint
UPDATE "outbox_jobs" SET "job_type" = 'PAYMENT_' || substr("job_type", 8), "updated_at" = now() WHERE "job_type" IN ('PAYPAL_VOID', 'PAYPAL_CAPTURE', 'PAYPAL_REFUND');--> statement-breakpoint
-- Staff requests made before 1.4.0 (legacy-deposit-pending:<id>:<ms>); the import mail keeps its bare legacy-deposit-pending:<id>.
UPDATE "outbox_jobs" SET "request_key" = 'deposit-request:' || substr("request_key", 24) WHERE "request_key" ~ '^legacy-deposit-pending:[0-9a-f-]{36}:[0-9]+$';--> statement-breakpoint
UPDATE "mail_templates" SET "system_code" = 'DEPOSIT_REQUESTED', "updated_at" = now() WHERE "system_code" = 'LEGACY_DEPOSIT_PENDING' AND NOT EXISTS (SELECT 1 FROM "mail_templates" WHERE "system_code" = 'DEPOSIT_REQUESTED');--> statement-breakpoint
UPDATE "email_logs" SET "system_template_code" = 'DEPOSIT_REQUESTED' WHERE "system_template_code" = 'LEGACY_DEPOSIT_PENDING';--> statement-breakpoint
UPDATE "telegram_logs" SET "event_type" = 'PAYMENT_AUTH_EXPIRED' WHERE "event_type" = 'PAYPAL_AUTH_EXPIRED';--> statement-breakpoint
-- job_type: only the PAYMENT_* names from now on (after the UPDATE above, so existing rows pass).
ALTER TABLE "outbox_jobs" DROP CONSTRAINT IF EXISTS "chk_outbox_jobs_job_type";--> statement-breakpoint
ALTER TABLE "outbox_jobs" ADD CONSTRAINT "chk_outbox_jobs_job_type" CHECK ("outbox_jobs"."job_type" IN ('PAYMENT_VOID', 'PAYMENT_CAPTURE', 'PAYMENT_REFUND', 'EMAIL_SEND', 'TELEGRAM_SEND')) NOT VALID;--> statement-breakpoint
-- Existing rows against the CHECKs 0030 added NOT VALID (the pre-check found no value outside the lists).
ALTER TABLE "outbox_jobs" VALIDATE CONSTRAINT "chk_outbox_jobs_job_type";--> statement-breakpoint
ALTER TABLE "outbox_jobs" VALIDATE CONSTRAINT "chk_outbox_jobs_status";--> statement-breakpoint
ALTER TABLE "email_logs" VALIDATE CONSTRAINT "chk_email_logs_status";--> statement-breakpoint
ALTER TABLE "telegram_logs" VALIDATE CONSTRAINT "chk_telegram_logs_target_type";--> statement-breakpoint
ALTER TABLE "telegram_logs" VALIDATE CONSTRAINT "chk_telegram_logs_status";--> statement-breakpoint
ALTER TABLE "webhook_events" VALIDATE CONSTRAINT "chk_webhook_events_provider";--> statement-breakpoint
ALTER TABLE "webhook_events" VALIDATE CONSTRAINT "chk_webhook_events_status";--> statement-breakpoint
ALTER TABLE "reservation_payments" VALIDATE CONSTRAINT "chk_reservation_payments_provider";--> statement-breakpoint
ALTER TABLE "reservation_payments" VALIDATE CONSTRAINT "chk_reservation_payments_payment_kind";--> statement-breakpoint
ALTER TABLE "reservation_payments" VALIDATE CONSTRAINT "chk_reservation_payments_status";--> statement-breakpoint
ALTER TABLE "reservation_payments" VALIDATE CONSTRAINT "chk_reservation_payments_capture_reason";
