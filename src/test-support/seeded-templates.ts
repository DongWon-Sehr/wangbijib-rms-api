import seed from '../infra/db/seed-data/mail-templates.json' with { type: 'json' };
import { renderSystemEmail as renderWith, type SystemEmailTemplateCode, type TemplateContext } from '../modules/notifications/templates.js';

/** Seeded (initial) subject/body of an automatic mail. */
export function seededTemplate(code: SystemEmailTemplateCode): { subject: string; bodyHtml: string } {
  const row = seed.find((r) => r.systemCode === code);
  if (!row) throw new Error(`seed has no ${code}`);
  return row;
}

/** renderSystemEmail with the seeded content, so unit tests cover the shipped templates. */
export const renderSeeded = (code: SystemEmailTemplateCode, ctx: TemplateContext) => renderWith(code, ctx, seededTemplate(code));
