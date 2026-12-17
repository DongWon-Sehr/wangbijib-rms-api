ALTER TABLE "reservations" ADD COLUMN "promo_text" text;--> statement-breakpoint
-- Upcoming online bookings at branches that show a promotion now get it (staff-made and legacy-imported rows excluded).
UPDATE "reservations" AS r
SET "promo_text" = b."promo_text_i18n"->>'en'
FROM "branches" AS b
WHERE r."branch_id" = b."id"
  AND NULLIF(b."promo_text_i18n"->>'en', '') IS NOT NULL
  AND r."status" IN ('CONFIRMED', 'PENDING_PAYMENT')
  AND r."reserved_date" >= (now() AT TIME ZONE 'Asia/Seoul')::date
  AND r."created_by_admin_id" IS NULL
  AND (r."private_notes" IS NULL OR r."private_notes" NOT LIKE '[이관] 레거시 예약%');--> statement-breakpoint
-- Mail templates holding the standard details table get a Promotion row under Special Request (hidden when empty).
UPDATE "mail_templates"
SET "body_html" = replace("body_html", '<tr data-if="notes"><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">Special Request</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">[[notes]]</td></tr>', '<tr data-if="notes"><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">Special Request</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">[[notes]]</td></tr><tr data-if="promo"><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">Promotion</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">[[promo]]</td></tr>')
WHERE position('<tr data-if="notes"><td style="padding:8px 12px;font-size:12px;color:#78716c;width:36%;border-bottom:1px solid #f5f5f4;">Special Request</td><td style="padding:8px 12px;font-size:13px;color:#1c1917;border-bottom:1px solid #f5f5f4;">[[notes]]</td></tr>' in "body_html") > 0
  AND position('[[promo]]' in "body_html") = 0;
