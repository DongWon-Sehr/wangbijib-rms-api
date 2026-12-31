CREATE TABLE "settlement_statement_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"statement_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"legacy_payment_id" uuid,
	"payment_id" uuid,
	"origin_month" char(7) NOT NULL,
	"reservation_code" text,
	"visit_date" date,
	"charged_at" timestamp with time zone NOT NULL,
	"refunded_at" timestamp with time zone,
	"currency" char(3) NOT NULL,
	"captured" numeric(12, 2) NOT NULL,
	"refunded" numeric(12, 2) NOT NULL,
	"fee" numeric(12, 2),
	"fee_bearer" text NOT NULL,
	"branch_paid" boolean NOT NULL,
	"pay_to_branch" numeric(12, 2) NOT NULL,
	"due_from_branch" numeric(12, 2) NOT NULL,
	"rate" numeric(12, 4) NOT NULL,
	"pay_to_branch_krw" bigint NOT NULL,
	"due_from_branch_krw" bigint NOT NULL,
	CONSTRAINT "chk_settlement_statement_items_kind" CHECK ("settlement_statement_items"."kind" IN ('CHARGE', 'ADJUSTMENT')),
	CONSTRAINT "chk_settlement_statement_items_fee_bearer" CHECK ("settlement_statement_items"."fee_bearer" IN ('BRANCH', 'HQ'))
);
--> statement-breakpoint
CREATE TABLE "settlement_statements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" uuid NOT NULL,
	"month" char(7) NOT NULL,
	"status" text DEFAULT 'CONFIRMED' NOT NULL,
	"rates" jsonb NOT NULL,
	"rate_date" date NOT NULL,
	"pay_to_branch_krw" bigint NOT NULL,
	"due_from_branch_krw" bigint NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone NOT NULL,
	"paid_on" date,
	"paid_note" text,
	"paid_by" uuid,
	"cancel_reason" text,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "chk_settlement_statements_status" CHECK ("settlement_statements"."status" IN ('CONFIRMED', 'PAID', 'CANCELLED')),
	CONSTRAINT "chk_settlement_statements_month" CHECK ("settlement_statements"."month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
ALTER TABLE "settlement_statement_items" ADD CONSTRAINT "settlement_statement_items_statement_id_settlement_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."settlement_statements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statement_items" ADD CONSTRAINT "settlement_statement_items_legacy_payment_id_legacy_reservation_payments_id_fk" FOREIGN KEY ("legacy_payment_id") REFERENCES "public"."legacy_reservation_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statement_items" ADD CONSTRAINT "settlement_statement_items_payment_id_reservation_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."reservation_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statements" ADD CONSTRAINT "settlement_statements_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statements" ADD CONSTRAINT "settlement_statements_confirmed_by_admin_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statements" ADD CONSTRAINT "settlement_statements_paid_by_admin_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_statements" ADD CONSTRAINT "settlement_statements_cancelled_by_admin_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_settlement_statement_items_statement" ON "settlement_statement_items" USING btree ("statement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_settlement_statements_live" ON "settlement_statements" USING btree ("branch_id","month") WHERE status <> 'CANCELLED';