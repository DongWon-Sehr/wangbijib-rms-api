-- Seeded templates are insert-only: give the deployed change mail the [[change_summary]] slot (changed fields only,
-- old value struck through). Before the first table (reservation details) when there is one, else at the end.
UPDATE "mail_templates"
SET "body_html" = CASE
      WHEN position('<table' in "body_html") > 0
        THEN regexp_replace("body_html", '<table', E'[[change_summary]]\n<table')
      ELSE "body_html" || E'\n[[change_summary]]'
    END,
    "updated_at" = now()
WHERE "system_code" = 'BOOKING_MODIFIED' AND position('[[change_summary]]' in "body_html") = 0;
