import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';

export type DbOrTx = Pick<Db, 'execute'>;

// Byte-order (UTF-8 codepoint) sort + dedupe prevents deadlocks when acquiring multiple locks (backend-architecture.md 4.1).
export function sortLockKeys(keys: string[]): string[] {
  return [...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function acquireAdvisoryLocks(tx: DbOrTx, keys: string[]): Promise<void> {
  for (const key of sortLockKeys(keys)) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

export const slotLockKey = (branchId: string, reservedDate: string, slotTime: string) =>
  `${branchId}:${reservedDate}:${slotTime}`;

/** Every change to settlement statements, so two admins cannot settle the same charge twice. */
export const SETTLEMENT_LOCK_KEY = 'settlement-statements';

export const customerEmailLockKey = (normalizedEmail: string) => `cust-email:${normalizedEmail}`;

export const customerPhoneLockKey = (e164Phone: string) => `cust-phone:${e164Phone}`;
