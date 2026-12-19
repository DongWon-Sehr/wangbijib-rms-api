-- api 1.6.0 (additive): super admin test mode per session (data-model.md admin_sessions). A 1.5.x container ignores the columns.
ALTER TABLE "admin_sessions" ADD COLUMN "test_role" text;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "test_branch_ids" uuid[];--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "chk_admin_sessions_test_role" CHECK ("admin_sessions"."test_role" IS NULL OR "admin_sessions"."test_role" IN ('VIEWER','MANAGER','ADMIN','SUPER_ADMIN'));