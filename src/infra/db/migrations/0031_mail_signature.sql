-- api 1.4.0 (release 1, additive): one shared mail signature. [[signature]] in a template body expands to it.
-- Every statement can run again. A 1.3.0 container (deploy overlap or /health rollback) renders [[signature]] as empty:
-- mails it sends then have no signature block, nothing else changes.
CREATE TABLE IF NOT EXISTS "mail_signature" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"body_html" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_mail_signature_single_row" CHECK ("mail_signature"."id")
);--> statement-breakpoint

-- Move the Gmail-hosted signature block out of stored templates. The block = the <table> around the mail-sig/ logo
-- (located by position, so attribute order and whitespace inside it do not matter); only it becomes [[signature]],
-- the rest of each body stays as written. Initial signature: the stored block if exactly one template's block differs
-- from the seed (owner-edited), else the seed block. The logo moves to this API (assets/public/brand); the relative src
-- becomes absolute per environment at render time.
DO $mig$
DECLARE
  seed_sig constant text := $sig$<table cellpadding="0" cellspacing="0" border="0" style="font-family:Arial,sans-serif;font-size:14px;color:rgb(51,51,51);line-height:1.6"><tbody><tr><td style="padding-right:10px"><img width="96" height="96" src="/api/v1/assets/brand/wangbijib-signature-logo.jpg" style="color:rgb(32,33,36);font-family:Arial,Helvetica,sans-serif;font-size:small"></td><td style="vertical-align:top"><span style="font-size:16px"><b>왕비집</b></span>&nbsp;<b>Wangbijib</b><br>🍖사대문 갈비명가&nbsp;Premium Galbi Restaurant in Seoul<br>🏆No.1 K-BBQ Restaurant<br>🎀Nominated for 2024 Blue Ribbon Survey (K-Cuisine Prize)&nbsp;<br></td></tr><tr><td colspan="2" style="padding-top:10px"><b>🛒&nbsp;Online Store&nbsp;</b>&nbsp; &nbsp;<a href="https://www.wangbijib.com/" target="_blank"><font color="#000000">왕비몰</font></a>&nbsp;(Available in Korea only)<br><b>📆&nbsp;Reservation&nbsp;</b>&nbsp; &nbsp;&nbsp;<a href="https://www.wangbijib-restaurant.com/" target="_blank"><font color="#000000">Wangbijib-restaurant</font></a>&nbsp;<br>📸&nbsp;<b>Instagram</b>&nbsp;<font size="1">&nbsp;</font>&nbsp; &nbsp; &nbsp;&nbsp;<a href="https://www.instagram.com/wangbijib_official" target="_blank"><font color="#000000">@wangbijib_official</font></a><br><b>💌&nbsp;E-mail</b>&nbsp;<font size="1">&nbsp;</font>&nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp;&nbsp;<a href="mailto:wangbijib@gmail.com" style="color:rgb(51,51,51)" target="_blank">wangbijib@gmail.com</a><br>📞&nbsp;<b>Phone</b>&nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp;+82) 070-4533-7028</td></tr></tbody></table>$sig$;
  asset constant text := '/api/v1/assets/brand/wangbijib-signature-logo.jpg';
  r record;
  pos int; s int; e int;
  blk text; edited text[] := '{}';
  found jsonb := '{}';
BEGIN
  FOR r IN SELECT id, name, body_html FROM mail_templates WHERE body_html LIKE '%mail-sig/%' AND body_html NOT ILIKE '%[[signature]]%' LOOP
    pos := strpos(r.body_html, 'mail-sig/');
    s := pos - strpos(reverse(left(r.body_html, pos)), reverse('<table')) - length('<table') + 2;
    e := strpos(substr(r.body_html, pos), '</table>');
    IF strpos(reverse(left(r.body_html, pos)), reverse('<table')) = 0 OR e = 0 THEN
      RAISE NOTICE 'mail_signature: template % (%) has a mail-sig image but no enclosing <table>; left unchanged', r.id, r.name;
      CONTINUE;
    END IF;
    e := pos + e - 1 + length('</table>');
    blk := substr(r.body_html, s, e - s);
    -- Nested tables (the block inside another table, or a table inside the block) would cut the body wrongly: skip.
    IF (length(blk) - length(replace(blk, '<table', ''))) / length('<table') <> 1
      OR (length(left(r.body_html, s - 1)) - length(replace(left(r.body_html, s - 1), '<table', ''))) / length('<table')
        <> (length(left(r.body_html, s - 1)) - length(replace(left(r.body_html, s - 1), '</table>', ''))) / length('</table>') THEN
      RAISE NOTICE 'mail_signature: template % (%) signature block has nested tables; left unchanged', r.id, r.name;
      CONTINUE;
    END IF;
    blk := regexp_replace(blk, 'https://ci[0-9]*\.googleusercontent\.com/mail-sig/[^"''[:space:]>]*', asset, 'g');
    IF regexp_replace(blk, '\s+', ' ', 'g') <> regexp_replace(seed_sig, '\s+', ' ', 'g') THEN
      edited := array_append(edited, blk);
    END IF;
    found := found || jsonb_build_object(r.id::text, jsonb_build_array(s, e));
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM mail_signature) THEN
    IF cardinality(edited) = 1 THEN
      INSERT INTO mail_signature (id, body_html) VALUES (true, edited[1]);
      RAISE NOTICE 'mail_signature: seeded from the one owner-edited template signature';
    ELSE
      INSERT INTO mail_signature (id, body_html) VALUES (true, seed_sig);
      RAISE NOTICE 'mail_signature: seeded from the seed signature (% edited template signatures)', cardinality(edited);
    END IF;
  END IF;

  FOR r IN SELECT id, body_html FROM mail_templates WHERE found ? id::text LOOP
    s := (found -> r.id::text ->> 0)::int;
    e := (found -> r.id::text ->> 1)::int;
    UPDATE mail_templates SET body_html = left(r.body_html, s - 1) || '[[signature]]' || substr(r.body_html, e), updated_at = now()
    WHERE id = r.id;
  END LOOP;
  RAISE NOTICE 'mail_signature: % template(s) converted', (SELECT count(*) FROM jsonb_object_keys(found));
END
$mig$;
