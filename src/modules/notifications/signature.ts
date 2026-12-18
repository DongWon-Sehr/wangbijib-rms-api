import type { Db } from '../../infra/db/client.js';
import { mailSignature } from '../../infra/db/schema/index.js';
import { mailAssetUrl } from './templates.js';

export async function getMailSignature(db: Pick<Db, 'select'>): Promise<{ bodyHtml: string; updatedAt: string | null }> {
  const [row] = await db.select().from(mailSignature).limit(1);
  return { bodyHtml: row?.bodyHtml ?? '', updatedAt: row ? row.updatedAt.toISOString() : null };
}

/**
 * The shared signature for a template body that has [[signature]] ('' otherwise). It is substituted as plain HTML
 * (renderVariables leaves its contents alone). Its API asset images (relative `/api/v1/assets/...`) become absolute
 * for this environment, since mail clients need a full URL.
 */
export async function signatureFor(db: Pick<Db, 'select'>, bodyHtml: string): Promise<string> {
  if (!/\[\[signature\]\]/i.test(bodyHtml)) return '';
  const { bodyHtml: sig } = await getMailSignature(db);
  return sig.replace(/(\ssrc=["'])\/api\/v1\/assets\//gi, (_, attr: string) => `${attr}${mailAssetUrl('')}`);
}
