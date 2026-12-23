-- api 1.7.0 (additive): 변경 문의 중 marker (data-model.md reservations.transfer_requested_at). A 1.6.x container ignores the column.
ALTER TABLE "reservations" ADD COLUMN "transfer_requested_at" timestamp with time zone;--> statement-breakpoint
-- Backfill: upcoming CONFIRMED reservations that already got a branch-change mail (requires_alt_branch template).
UPDATE "reservations" r
SET "transfer_requested_at" = m.sent_at
FROM (
  SELECT el.reservation_id, MAX(el.sent_at) AS sent_at
  FROM "email_logs" el
  JOIN "mail_templates" mt ON mt.id = el.template_id
  WHERE mt.requires_alt_branch = true AND el.status IN ('SENT', 'DELIVERED') AND el.sent_at IS NOT NULL
  GROUP BY el.reservation_id
) m
WHERE r.id = m.reservation_id
  AND r.status = 'CONFIRMED'
  AND r.transferred_to_reservation_id IS NULL
  AND r.transfer_requested_at IS NULL
  AND r.reserved_date >= (now() AT TIME ZONE 'Asia/Seoul')::date;
