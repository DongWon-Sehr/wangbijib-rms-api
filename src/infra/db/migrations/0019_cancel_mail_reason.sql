-- Seeded templates are insert-only: the deployed cancel mail drops its deposit paragraph (results now go out as
-- DEPOSIT_VOIDED / DEPOSIT_CAPTURED after the provider succeeds); the slot becomes the automatic-cancel reason.
-- The console editor may have saved the token wrapped in <p>, so that form is replaced first (no nested <p>).
UPDATE "mail_templates"
SET "body_html" = replace(
      replace("body_html", '<p>[[deposit_notice]]</p>', '<p data-if="cancel_reason" style="margin:12px 0;padding:12px;background:#faf8f5;border-radius:8px;font-size:13px;"><strong>Reason:</strong> [[cancel_reason]]</p>'),
      '[[deposit_notice]]', '<p data-if="cancel_reason" style="margin:12px 0;padding:12px;background:#faf8f5;border-radius:8px;font-size:13px;"><strong>Reason:</strong> [[cancel_reason]]</p>'),
    "updated_at" = now()
WHERE "system_code" = 'BOOKING_CANCELLED' AND position('[[deposit_notice]]' in "body_html") > 0 AND position('[[cancel_reason]]' in "body_html") = 0;
