CREATE TABLE "reservation_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_id" uuid NOT NULL,
	"provider" text DEFAULT 'paypal' NOT NULL,
	"payment_kind" text DEFAULT 'INITIAL' NOT NULL,
	"order_id" text,
	"authorization_id" text,
	"capture_id" text,
	"refund_id" text,
	"authorized_amount" numeric(10, 2) NOT NULL,
	"captured_amount" numeric(10, 2),
	"refunded_amount" numeric(10, 2),
	"paypal_fee" numeric(10, 2),
	"net_amount" numeric(10, 2),
	"penalty_rate" smallint,
	"capture_reason" text,
	"currency" char(3) DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'CREATED' NOT NULL,
	"pending_changes_json" jsonb,
	"base_version" integer,
	"pending_expires_at" timestamp with time zone,
	"authorized_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"captured_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"refunded_at" timestamp with time zone,
	"raw_payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservation_payments_order_id_unique" UNIQUE("order_id"),
	CONSTRAINT "reservation_payments_authorization_id_unique" UNIQUE("authorization_id"),
	CONSTRAINT "reservation_payments_capture_id_unique" UNIQUE("capture_id"),
	CONSTRAINT "reservation_payments_refund_id_unique" UNIQUE("refund_id")
);
--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD CONSTRAINT "reservation_payments_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_reservation_payments_res_id" ON "reservation_payments" USING btree ("reservation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reservation_payments_one_authorized" ON "reservation_payments" USING btree ("reservation_id") WHERE "reservation_payments"."status" = 'AUTHORIZED';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reservation_payments_one_pending_incremental" ON "reservation_payments" USING btree ("reservation_id") WHERE "reservation_payments"."payment_kind" = 'INCREMENTAL' AND "reservation_payments"."status" = 'CREATED';