CREATE TABLE "payment_provider_settings" (
	"code" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- PayPal keeps working as before; Stripe starts off and is switched on in the console after a connection check.
INSERT INTO "payment_provider_settings" ("code", "enabled") VALUES ('paypal', true), ('stripe', false) ON CONFLICT DO NOTHING;
