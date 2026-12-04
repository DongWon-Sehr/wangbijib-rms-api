CREATE TABLE "branch_operating_hours" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" uuid NOT NULL,
	"day_of_week" smallint NOT NULL,
	"is_closed" boolean DEFAULT false NOT NULL,
	"open_time" time DEFAULT '11:30:00' NOT NULL,
	"close_time" time DEFAULT '21:00:00' NOT NULL,
	"break_start_time" time,
	"break_end_time" time,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_branch_operating_hours_branch_day" UNIQUE("branch_id","day_of_week"),
	CONSTRAINT "chk_branch_operating_hours_day" CHECK ("branch_operating_hours"."day_of_week" BETWEEN 0 AND 6),
	CONSTRAINT "chk_branch_operating_hours_open_close" CHECK ("branch_operating_hours"."open_time" < "branch_operating_hours"."close_time"),
	CONSTRAINT "chk_branch_operating_hours_break_range" CHECK (("branch_operating_hours"."break_start_time" IS NULL AND "branch_operating_hours"."break_end_time" IS NULL) OR ("branch_operating_hours"."break_start_time" IS NOT NULL AND "branch_operating_hours"."break_end_time" IS NOT NULL AND "branch_operating_hours"."open_time" < "branch_operating_hours"."break_start_time" AND "branch_operating_hours"."break_start_time" < "branch_operating_hours"."break_end_time" AND "branch_operating_hours"."break_end_time" <= "branch_operating_hours"."close_time"))
);
--> statement-breakpoint
CREATE TABLE "branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name_i18n" jsonb NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"google_map_link" text,
	"description_i18n" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"promo_text_i18n" jsonb,
	"is_new" boolean DEFAULT false NOT NULL,
	"display_order" smallint DEFAULT 0 NOT NULL,
	"max_pax" smallint DEFAULT 20 NOT NULL,
	"booking_cutoff_hours" integer DEFAULT 6 NOT NULL,
	"modify_cutoff_minutes" integer DEFAULT 30 NOT NULL,
	"cancel_cutoff_minutes" integer DEFAULT 1 NOT NULL,
	"max_advance_days" integer DEFAULT 21 NOT NULL,
	"telegram_chat_id" text,
	"booking_mode" text DEFAULT 'ONLINE' NOT NULL,
	"holiday_uses_sunday_hours" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branches_slug_unique" UNIQUE("slug"),
	CONSTRAINT "chk_branches_name_i18n" CHECK ("branches"."name_i18n" ? 'en' AND "branches"."name_i18n" ? 'ko'),
	CONSTRAINT "chk_branches_max_pax" CHECK ("branches"."max_pax" >= 0 AND "branches"."max_pax" <= 79),
	CONSTRAINT "chk_branches_booking_cutoff_hours" CHECK ("branches"."booking_cutoff_hours" >= 0),
	CONSTRAINT "chk_branches_modify_cutoff_minutes" CHECK ("branches"."modify_cutoff_minutes" >= 0),
	CONSTRAINT "chk_branches_cancel_cutoff_minutes" CHECK ("branches"."cancel_cutoff_minutes" >= 0),
	CONSTRAINT "chk_branches_max_advance_days" CHECK ("branches"."max_advance_days" >= 1 AND "branches"."max_advance_days" <= 26),
	CONSTRAINT "chk_branches_booking_mode" CHECK ("branches"."booking_mode" IN ('ONLINE', 'WALK_IN_ONLY', 'HIDDEN'))
);
--> statement-breakpoint
CREATE TABLE "public_holidays" (
	"holiday_date" date PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_public_holidays_source" CHECK ("public_holidays"."source" IN ('API', 'MANUAL'))
);
--> statement-breakpoint
CREATE TABLE "slot_defaults" (
	"branch_id" uuid NOT NULL,
	"slot_time" time NOT NULL,
	"capacity" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slot_defaults_branch_id_slot_time_pk" PRIMARY KEY("branch_id","slot_time"),
	CONSTRAINT "chk_slot_defaults_slot_time" CHECK (EXTRACT(MINUTE FROM "slot_defaults"."slot_time")::int % 10 = 0 AND EXTRACT(SECOND FROM "slot_defaults"."slot_time") = 0),
	CONSTRAINT "chk_slot_defaults_capacity" CHECK ("slot_defaults"."capacity" >= 0)
);
--> statement-breakpoint
CREATE TABLE "slot_overrides" (
	"branch_id" uuid NOT NULL,
	"override_date" date NOT NULL,
	"slot_time" time NOT NULL,
	"capacity" smallint NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slot_overrides_branch_id_override_date_slot_time_pk" PRIMARY KEY("branch_id","override_date","slot_time"),
	CONSTRAINT "chk_slot_overrides_slot_time" CHECK (EXTRACT(MINUTE FROM "slot_overrides"."slot_time")::int % 10 = 0 AND EXTRACT(SECOND FROM "slot_overrides"."slot_time") = 0),
	CONSTRAINT "chk_slot_overrides_capacity" CHECK ("slot_overrides"."capacity" >= 0)
);
--> statement-breakpoint
CREATE TABLE "telegram_channels" (
	"code" text PRIMARY KEY NOT NULL,
	"chat_id" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_telegram_channels_code" CHECK ("telegram_channels"."code" IN ('HQ', 'ALERT'))
);
--> statement-breakpoint
ALTER TABLE "branch_operating_hours" ADD CONSTRAINT "branch_operating_hours_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slot_defaults" ADD CONSTRAINT "slot_defaults_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slot_overrides" ADD CONSTRAINT "slot_overrides_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slot_overrides" ADD CONSTRAINT "slot_overrides_branch_id_slot_time_slot_defaults_branch_id_slot_time_fk" FOREIGN KEY ("branch_id","slot_time") REFERENCES "public"."slot_defaults"("branch_id","slot_time") ON DELETE cascade ON UPDATE no action;