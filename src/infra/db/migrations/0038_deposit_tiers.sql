-- api 1.13.0: every deposit tier editable in the console (data-model.md booking_policy.deposit_tiers). The existing row takes the
-- default (5~8 $50, 9~19 $100, then +$100 per 10 up to 79). Drops 0037's two columns, which no deployed version reads.
ALTER TABLE "booking_policy" DROP CONSTRAINT "chk_booking_policy_small_group_deposit_min_pax";--> statement-breakpoint
ALTER TABLE "booking_policy" DROP CONSTRAINT "chk_booking_policy_small_group_deposit_usd";--> statement-breakpoint
ALTER TABLE "booking_policy" ADD COLUMN "deposit_tiers" jsonb DEFAULT '[{"minPax":5,"maxPax":8,"amountUsd":50},{"minPax":9,"maxPax":19,"amountUsd":100},{"minPax":20,"maxPax":29,"amountUsd":200},{"minPax":30,"maxPax":39,"amountUsd":300},{"minPax":40,"maxPax":49,"amountUsd":400},{"minPax":50,"maxPax":59,"amountUsd":500},{"minPax":60,"maxPax":69,"amountUsd":600},{"minPax":70,"maxPax":79,"amountUsd":700}]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_policy" DROP COLUMN "small_group_deposit_min_pax";--> statement-breakpoint
ALTER TABLE "booking_policy" DROP COLUMN "small_group_deposit_usd";