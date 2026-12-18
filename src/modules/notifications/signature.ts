import type { Db } from '../../infra/db/client.js';
import { mailSignature } from '../../infra/db/schema/index.js';
import { mailAssetUrl } from './templates.js';

const SIGNATURE_TOKEN = /\[\[signature\]\]/gi;

export async function getMailSignature(db: Pick<Db, 'select'>): Promise<{ bodyHtml: string; updatedAt: string | null }> {
  const [row] = await db.select().from(mailSignature).limit(1);
  return { bodyHtml: row?.bodyHtml ?? '', updatedAt: row ? row.updatedAt.toISOString() : null };
}

/**
 * Inlines the shared signature where a template body has [[signature]], before variables render, so variables
 * inside the signature render (and escape) like the rest of the body. Its API asset images (relative
 * `/api/v1/assets/...`) become absolute for this environment, since mail clients need a full URL.
 */
export async function expandSignature(db: Pick<Db, 'select'>, bodyHtml: string): Promise<string> {
  if (!bodyHtml.match(SIGNATURE_TOKEN)) return bodyHtml;
  const { bodyHtml: sig } = await getMailSignature(db);
  // A [[signature]] inside the signature is left for renderVariables, which has no such key: it renders empty.
  const html = sig.replace(/(\ssrc=["'])\/api\/v1\/assets\//gi, (_, attr: string) => `${attr}${mailAssetUrl('')}`);
  return bodyHtml.replace(SIGNATURE_TOKEN, () => html);
}
