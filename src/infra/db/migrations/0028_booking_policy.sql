CREATE TABLE "booking_policy" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"booking_cutoff_hours" integer DEFAULT 6 NOT NULL,
	"modify_cutoff_minutes" integer DEFAULT 30 NOT NULL,
	"cancel_cutoff_minutes" integer DEFAULT 1 NOT NULL,
	"max_advance_days" integer DEFAULT 21 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_booking_policy_single_row" CHECK ("booking_policy"."id"),
	CONSTRAINT "chk_booking_policy_booking_cutoff_hours" CHECK ("booking_policy"."booking_cutoff_hours" >= 0 AND "booking_policy"."booking_cutoff_hours" <= 720),
	CONSTRAINT "chk_booking_policy_modify_cutoff_minutes" CHECK ("booking_policy"."modify_cutoff_minutes" >= 0 AND "booking_policy"."modify_cutoff_minutes" <= 43200),
	CONSTRAINT "chk_booking_policy_cancel_cutoff_minutes" CHECK ("booking_policy"."cancel_cutoff_minutes" >= 0 AND "booking_policy"."cancel_cutoff_minutes" <= 43200),
	CONSTRAINT "chk_booking_policy_max_advance_days" CHECK ("booking_policy"."max_advance_days" >= 1 AND "booking_policy"."max_advance_days" <= 30)
);
--> statement-breakpoint
-- One shared row from the current branch values: the strictest window and the longest cutoffs, so nothing gets looser.
INSERT INTO "booking_policy" ("id", "booking_cutoff_hours", "modify_cutoff_minutes", "cancel_cutoff_minutes", "max_advance_days")
SELECT true, LEAST(COALESCE(max("booking_cutoff_hours"), 6), 720), LEAST(COALESCE(max("modify_cutoff_minutes"), 30), 43200), LEAST(COALESCE(max("cancel_cutoff_minutes"), 1), 43200), COALESCE(min("max_advance_days"), 21)
FROM "branches";
--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT "chk_branches_booking_cutoff_hours";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT "chk_branches_modify_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT "chk_branches_cancel_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP CONSTRAINT "chk_branches_max_advance_days";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN "booking_cutoff_hours";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN "modify_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN "cancel_cutoff_minutes";--> statement-breakpoint
ALTER TABLE "branches" DROP COLUMN "max_advance_days";