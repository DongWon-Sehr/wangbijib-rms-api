CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"key" text NOT NULL,
	"scope" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" text NOT NULL,
	"response_status" smallint,
	"response_body" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_key_scope_pk" PRIMARY KEY("key","scope"),
	CONSTRAINT "chk_idempotency_keys_status" CHECK ("idempotency_keys"."status" IN ('IN_PROGRESS','COMPLETED','FAILED'))
);
--> statement-breakpoint
CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_code" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"reserved_date" date NOT NULL,
	"slot_time" time NOT NULL,
	"reserved_at" timestamp with time zone NOT NULL,
	"pax" smallint NOT NULL,
	"guest_name" text NOT NULL,
	"guest_email" text NOT NULL,
	"guest_phone" text NOT NULL,
	"guest_country_code" varchar(7) DEFAULT 'UNKNOWN' NOT NULL,
	"locale" varchar(5) DEFAULT 'en' NOT NULL,
	"notes" text,
	"internal_notes" text,
	"private_notes" text,
	"search_text" text GENERATED ALWAYS AS (reservation_code || ' ' || guest_name || ' ' || guest_email || ' ' || guest_phone || ' ' || COALESCE(notes, '') || ' ' || COALESCE(internal_notes, '') || ' ' || COALESCE(private_notes, '')) STORED,
	"status" text NOT NULL,
	"deposit_status" text DEFAULT 'NA' NOT NULL,
	"deposit_amount" numeric(10, 2) DEFAULT '0' NOT NULL,
	"manage_token_version" integer DEFAULT 1 NOT NULL,
	"created_by_admin_id" uuid,
	"pending_expires_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"policy_version" varchar(32),
	"policy_agreed_at" timestamp with time zone,
	"cancel_reason" text,
	"transferred_from_reservation_id" uuid,
	"transferred_to_reservation_id" uuid,
	"cancelled_at" timestamp with time zone,
	"no_show_at" timestamp with time zone,
	"anonymized_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservations_reservationCode_unique" UNIQUE("reservation_code"),
	CONSTRAINT "chk_reservations_pax" CHECK ("reservations"."pax" >= 1 AND "reservations"."pax" <= 100),
	CONSTRAINT "chk_reservations_status" CHECK ("reservations"."status" IN ('PENDING_PAYMENT','CONFIRMED','NO_SHOW','CANCELLED','EXPIRED')),
	CONSTRAINT "chk_reservations_deposit_status" CHECK ("reservations"."deposit_status" IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','CAPTURE_DECLINED','TRANSFERRED')),
	CONSTRAINT "chk_reservations_deposit_amount" CHECK ("reservations"."deposit_amount" >= 0),
	CONSTRAINT "chk_reservations_pending_expires" CHECK (("reservations"."status" = 'PENDING_PAYMENT') = ("reservations"."pending_expires_at" IS NOT NULL)),
	CONSTRAINT "chk_reservations_transfer_to" CHECK ("reservations"."transferred_to_reservation_id" IS NULL OR ("reservations"."status" = 'CANCELLED' AND "reservations"."cancel_reason" = 'BRANCH_TRANSFER'))
);
--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_transferred_from_reservation_id_reservations_id_fk" FOREIGN KEY ("transferred_from_reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_transferred_to_reservation_id_reservations_id_fk" FOREIGN KEY ("transferred_to_reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_idempotency_keys_expires" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reservations_transferred_from" ON "reservations" USING btree ("transferred_from_reservation_id") WHERE "reservations"."transferred_from_reservation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_reservations_slot_active" ON "reservations" USING btree ("branch_id","reserved_date","slot_time") WHERE "reservations"."status" IN ('PENDING_PAYMENT', 'CONFIRMED');--> statement-breakpoint
CREATE INDEX "idx_reservations_pending_expires" ON "reservations" USING btree ("pending_expires_at") WHERE "reservations"."status" = 'PENDING_PAYMENT';--> statement-breakpoint
CREATE INDEX "idx_reservations_auto_void_due" ON "reservations" USING btree ("reserved_date") WHERE "reservations"."status" = 'CONFIRMED' AND "reservations"."deposit_status" = 'AUTHORIZED';--> statement-breakpoint
CREATE INDEX "idx_reservations_branch_date" ON "reservations" USING btree ("branch_id","reserved_date" DESC,"slot_time");--> statement-breakpoint
CREATE INDEX "idx_reservations_created_at" ON "reservations" USING btree ("created_at" DESC);--> statement-breakpoint
CREATE INDEX "idx_reservations_guest_phone_active" ON "reservations" USING btree ("guest_phone") WHERE "reservations"."status" IN ('PENDING_PAYMENT', 'CONFIRMED');--> statement-breakpoint
CREATE INDEX "idx_reservations_guest_email" ON "reservations" USING btree (LOWER("guest_email"),"reserved_date" DESC);--> statement-breakpoint
CREATE INDEX "idx_reservations_stats" ON "reservations" USING btree ("reserved_date","branch_id","status","guest_country_code");--> statement-breakpoint
CREATE INDEX "idx_reservations_unmasked" ON "reservations" USING btree ("reserved_date") WHERE "reservations"."anonymized_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_reservations_search_text_trgm" ON "reservations" USING gin ("search_text" gin_trgm_ops);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sync_reservation_reserved_at() RETURNS trigger AS $$
BEGIN
	NEW.reserved_at := (NEW.reserved_date + NEW.slot_time) AT TIME ZONE 'Asia/Seoul';
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER trg_reservations_sync_reserved_at
	BEFORE INSERT OR UPDATE OF reserved_date, slot_time ON "reservations"
	FOR EACH ROW EXECUTE FUNCTION sync_reservation_reserved_at();
