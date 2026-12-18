-- LEGACY_PENDING -> DEPOSIT_PENDING (payment-and-deposit-policy.md 3.6): staff-created 9+ reservations now owe the
-- deposit the same way, each with its own deadline (deposit_due_at). Imported rows keep the private-note import
-- marker, so they stay distinguishable, and keep their old deadline (D-2 00:00 KST).
ALTER TABLE "reservations" DROP CONSTRAINT "chk_reservations_deposit_status";--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN IF NOT EXISTS "deposit_due_at" timestamp with time zone;--> statement-breakpoint
UPDATE "reservations"
SET "deposit_status" = 'DEPOSIT_PENDING',
    "deposit_due_at" = COALESCE("deposit_due_at", (("reserved_date" - 2)::timestamp AT TIME ZONE 'Asia/Seoul'))
WHERE "deposit_status" = 'LEGACY_PENDING';--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "chk_reservations_deposit_status" CHECK ("reservations"."deposit_status" IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','CAPTURE_DECLINED','TRANSFERRED','CARD_SAVED','AUTH_FAILED','DEPOSIT_PENDING'));--> statement-breakpoint
-- Seeded templates are insert-only: rename and reword the deployed mail only where a console edit has not changed it
-- (name still the seeded one; each replace() is a no-op when its seeded sentence is gone).
UPDATE "mail_templates" SET "name" = '예약금 결제 요청', "updated_at" = now()
WHERE "system_code" = 'LEGACY_DEPOSIT_PENDING' AND "name" = '레거시 예약금 결제 요청';--> statement-breakpoint
UPDATE "mail_templates" SET "body_html" = replace("body_html", 'thank you for booking with us on our previous website. Your reservation has been moved to our new booking site, but the deposit of [[deposit_amount]] for your group has not been paid yet.', 'thank you for your reservation. A deposit of [[deposit_amount]] is required for your group and has not been paid yet.'), "updated_at" = now()
WHERE "system_code" = 'LEGACY_DEPOSIT_PENDING' AND position('on our previous website' in "body_html") > 0;--> statement-breakpoint
UPDATE "mail_templates" SET "body_html" = replace("body_html", '<b>Please pay the deposit from the link below by 11:59 PM Korea time, 3 days before your visit.</b>', '<b>Please pay the deposit from the link below by the payment deadline.</b>'), "updated_at" = now()
WHERE "system_code" = 'LEGACY_DEPOSIT_PENDING' AND position('3 days before your visit.</b>' in "body_html") > 0;
