-- Seeded templates are insert-only: drop "KST" from the deployed guest mail bodies (owner decision, v0.10.1).
-- Plain replace of the exact seeded strings only; re-running is a no-op, edited text elsewhere is left as it is.
UPDATE "mail_templates"
SET "body_html" = replace(
      replace("body_html", 'Date &amp; Time (KST)', 'Date &amp; Time'),
      '11:59 PM Korea time (KST), 3 days', '11:59 PM Korea time, 3 days'),
    "updated_at" = now()
WHERE position('Date &amp; Time (KST)' in "body_html") > 0
   OR position('11:59 PM Korea time (KST), 3 days' in "body_html") > 0;
