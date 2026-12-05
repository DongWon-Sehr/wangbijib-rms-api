import { getRequestContext } from '../../infra/context/request-context.js';
import type { Db } from '../../infra/db/client.js';
import { activityLogs, type ActorType } from '../../infra/db/schema/admin.js';

// security-rbac-and-privacy-policy.md 4.4 — never store tokens/secrets in activity_logs.changes_json.
const SENSITIVE_KEYS = new Set([
  'manageToken',
  'manage_token',
  'token_hash',
  'tokenHash',
  'raw_payload',
  'rawPayload',
  'turnstileToken',
  'turnstile_token',
  'authorization',
  'cookie',
  'access_token',
  'accessToken',
  'refresh_token',
  'refreshToken',
  'state',
  'password',
  'secret',
]);

export function sanitizeChanges(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeChanges);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k)) continue;
      out[k] = sanitizeChanges(v);
    }
    return out;
  }
  return value;
}

export interface ActivityLogInput {
  actorType: ActorType;
  actorId?: string | null;
  actorEmail?: string | null;
  actorName?: string | null;
  ip?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  targetSummary?: string | null;
  changes?: Record<string, unknown>;
  details?: string | null;
  status?: 'SUCCESS' | 'FAILURE';
}

type DbOrTx = Pick<Db, 'insert'>;

export async function writeActivityLog(db: DbOrTx, input: ActivityLogInput): Promise<void> {
  await db.insert(activityLogs).values({
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    actorEmail: input.actorEmail ?? null,
    actorName: input.actorName ?? null,
    // Falls back to the HTTP request's client IP so every admin/guest action records `ip` (policy 4.4).
    ip: input.ip ?? getRequestContext()?.ip ?? null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    targetSummary: input.targetSummary ?? null,
    changesJson: (sanitizeChanges(input.changes ?? {}) as Record<string, unknown>) ?? {},
    details: input.details ?? null,
    status: input.status ?? 'SUCCESS',
  });
}
