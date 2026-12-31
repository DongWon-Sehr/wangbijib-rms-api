CREATE TABLE "legacy_reservation_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"reservation_id" uuid,
	"branch_id" uuid,
	"charged_at" timestamp with time zone NOT NULL,
	"refunded_at" timestamp with time zone,
	"currency" char(3) NOT NULL,
	"gross" numeric(12, 2) NOT NULL,
	"refunded_amount" numeric(12, 2) DEFAULT '0' NOT NULL,
	"fee" numeric(12, 2),
	"fee_returned" numeric(12, 2) DEFAULT '0' NOT NULL,
	"match_method" text,
	"customer_name" text,
	"customer_email" text,
	"visit_date" date,
	"pax" smallint,
	"manual_refund_amount" numeric(12, 2),
	"manual_refunded_at" timestamp with time zone,
	"fee_bearer" text DEFAULT 'BRANCH' NOT NULL,
	"excluded" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_reservation_payments_external_id_unique" UNIQUE("external_id"),
	CONSTRAINT "chk_legacy_reservation_payments_source" CHECK ("legacy_reservation_payments"."source" IN ('stripe', 'paypal')),
	CONSTRAINT "chk_legacy_reservation_payments_match_method" CHECK ("legacy_reservation_payments"."match_method" IS NULL OR "legacy_reservation_payments"."match_method" IN ('email', 'name', 'memo_name', 'manual')),
	CONSTRAINT "chk_legacy_reservation_payments_fee_bearer" CHECK ("legacy_reservation_payments"."fee_bearer" IN ('BRANCH', 'HQ'))
);
--> statement-breakpoint
ALTER TABLE "legacy_reservation_payments" ADD CONSTRAINT "legacy_reservation_payments_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_reservation_payments" ADD CONSTRAINT "legacy_reservation_payments_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE no action;