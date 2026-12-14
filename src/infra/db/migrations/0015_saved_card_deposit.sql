ALTER TABLE "reservations" DROP CONSTRAINT "chk_reservations_deposit_status";--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD COLUMN "saved_customer_id" text;--> statement-breakpoint
ALTER TABLE "reservation_payments" ADD COLUMN "saved_payment_method_id" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "chk_reservations_deposit_status" CHECK ("reservations"."deposit_status" IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','CAPTURE_DECLINED','TRANSFERRED','CARD_SAVED','AUTH_FAILED'));