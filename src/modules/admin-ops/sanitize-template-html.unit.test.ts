import { describe, expect, it } from 'vitest';
import seed from '../../infra/db/seed-data/mail-templates.json' with { type: 'json' };
import { sanitizeTemplateHtml } from './sanitize-template-html.js';

const shape = (html: string) => (html.match(/<[a-z0-9]+|\s[a-z-]+="/gi) ?? []).map((s) => s.trim().toLowerCase()).sort();

describe('sanitizeTemplateHtml', () => {
  it('drops everything outside the allowlist', () => {
    const out = sanitizeTemplateHtml(
      '<p onclick="x()">hi</p><script>alert(1)</script><style>p{}</style><svg onload="x()"></svg>' +
        '<a href="JaVaScript:alert(1)">a</a><a href="data:text/html,x">b</a><img src="x" onerror="x()"><iframe src="//e"></iframe><form></form>',
    );
    expect(out).toBe('<p>hi</p><a>a</a><a>b</a><img src="x" />');
  });

  it('keeps variables, conditional blocks, inline styles and layout attributes', () => {
    const html = '<table role="presentation" width="100%" cellpadding="0"><tbody><tr data-if="deposit_amount"><td style="color:#8B2635" colspan="2"><a href="[[manage_url]]" target="_blank">[[customer_name]]</a></td></tr></tbody></table>';
    expect(shape(sanitizeTemplateHtml(html))).toEqual(shape(html));
    expect(sanitizeTemplateHtml(html)).toContain('href="[[manage_url]]"');
  });

  it('leaves every seeded template body structurally unchanged', () => {
    for (const t of JSON.stringify(seed).match(/"bodyHtml":"(?:[^"\\]|\\.)*"/g) ?? []) {
      const body = JSON.parse(`{${t}}`).bodyHtml as string;
      expect(shape(sanitizeTemplateHtml(body))).toEqual(shape(body));
    }
  });
});
