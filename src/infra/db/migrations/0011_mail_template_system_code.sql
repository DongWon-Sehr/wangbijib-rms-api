ALTER TABLE "mail_templates" ADD COLUMN "system_code" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "reminder_sent_date" date;--> statement-breakpoint
ALTER TABLE "mail_templates" ADD CONSTRAINT "mail_templates_system_code_unique" UNIQUE("system_code");