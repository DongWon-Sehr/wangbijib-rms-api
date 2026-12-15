-- Seeded templates are insert-only: give the deployed change mail's reservation details card an "Updated reservation"
-- header row (same style as the [[change_summary]] "What changed" header). Targets only the table whose first row is
-- "Reservation Code"; bodies without that card, or that already have the header, are left as they are.
UPDATE "mail_templates"
SET "body_html" = regexp_replace(
      "body_html",
      '(<table[^>]*>\s*(?:<tbody[^>]*>)?\s*)(<tr[^>]*>\s*<td[^>]*>\s*Reservation Code\s*</td>)',
      '\1<tr><td colspan="2" style="padding:8px 12px;font-size:12px;font-weight:700;color:#1c1917;background:#faf8f5;border-bottom:1px solid #f5f5f4;">Updated reservation</td></tr>\2'),
    "updated_at" = now()
WHERE "system_code" = 'BOOKING_MODIFIED'
  AND position('Updated reservation' in "body_html") = 0
  AND "body_html" ~ '<table[^>]*>\s*(?:<tbody[^>]*>)?\s*<tr[^>]*>\s*<td[^>]*>\s*Reservation Code\s*</td>';
