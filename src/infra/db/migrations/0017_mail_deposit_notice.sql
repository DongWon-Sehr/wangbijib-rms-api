-- Seeded templates are insert-only: give the deployed confirm/modify mails the [[deposit_notice]] slot (filled only
-- for saved-card deposits). Before the manage button when it is still there, else at the end.
UPDATE "mail_templates"
SET "body_html" = CASE
      WHEN position('<p data-if="manage_url"' in "body_html") > 0
        THEN regexp_replace("body_html", '<p data-if="manage_url"', E'[[deposit_notice]]\n<p data-if="manage_url"')
      ELSE "body_html" || E'\n[[deposit_notice]]'
    END,
    "updated_at" = now()
WHERE "system_code" IN ('BOOKING_CONFIRMED', 'BOOKING_MODIFIED') AND position('[[deposit_notice]]' in "body_html") = 0;
