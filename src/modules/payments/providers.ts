import { and, asc, eq, gt, ne } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import { branches, CHECKOUT_PROVIDERS, paymentProviderSettings, type CheckoutProvider } from '../../infra/db/schema/index.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { ConflictError, DomainError, ValidationError } from '../../infra/http/errors.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';

/**
 * Longest booking window allowed while PayPal takes deposits. PayPal keeps an authorization about 29 days
 * from booking and this app never reauthorizes, so the visit must fall well inside that; 21 is the safety margin.
 */
export const PAYPAL_MAX_ADVANCE_DAYS = 21;
export const PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED = 'PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED';

export type PaymentChecks = Partial<Record<CheckoutProvider, () => Promise<void>>>;
// Apps built without checks (tests): PayPal only, always passing.
const DEFAULT_CHECKS: PaymentChecks = { paypal: async () => {} };

/** The provider guests pay a new deposit with: exactly one is on at a time (setProviderEnabled); a list for API compatibility. */
export async function listEnabledProviders(db: Pick<Db, 'select'>): Promise<CheckoutProvider[]> {
  const rows = await db
    .select({ code: paymentProviderSettings.code })
    .from(paymentProviderSettings)
    .where(eq(paymentProviderSettings.enabled, true))
    .orderBy(asc(paymentProviderSettings.code));
  return rows.map((r) => r.code);
}

/** The guest's choice if it is switched on, else the first enabled provider; null when none is on. */
export async function pickCheckoutProvider(db: Pick<Db, 'select'>, requested?: CheckoutProvider): Promise<CheckoutProvider | null> {
  const enabled = await listEnabledProviders(db);
  if (requested && !enabled.includes(requested)) throw new ValidationError('This payment method is not available.');
  return requested ?? enabled[0] ?? null;
}

export async function listProviderSettings(db: Db, checks: PaymentChecks = DEFAULT_CHECKS) {
  const rows = await db.select().from(paymentProviderSettings);
  return CHECKOUT_PROVIDERS.map((code) => {
    const row = rows.find((r) => r.code === code);
    return {
      code,
      // Keys are set in the server env; without them the provider cannot be switched on.
      configured: Boolean(checks[code]),
      enabled: row?.enabled ?? false,
      checkedAt: row?.checkedAt?.toISOString() ?? null,
    };
  });
}

export async function setProviderEnabled(
  db: Db,
  principal: AdminPrincipal,
  code: CheckoutProvider,
  enabled: boolean,
  clock: ClockPort,
  checks: PaymentChecks = DEFAULT_CHECKS,
) {
  const now = clock.now();
  let checkedAt: Date | undefined;
  if (enabled) {
    const check = checks[code];
    if (!check) throw new DomainError(409, 'PROVIDER_NOT_CONFIGURED', 'API keys for this provider are not set on the server.');
    try {
      await check();
    } catch (err) {
      // The provider's own message says what is wrong with the key; it never contains the key itself.
      throw new DomainError(422, 'PROVIDER_CHECK_FAILED', `Connection check failed: ${String((err as Error).message).slice(0, 300)}`);
    }
    checkedAt = now;
  } else if ((await listEnabledProviders(db)).every((c) => c === code)) {
    throw new DomainError(409, 'LAST_PROVIDER', 'One payment provider must stay enabled; switch the other one on instead.');
  }
  // One provider at a time: switching one on switches the other off in the same transaction.
  const switchedOff = await db.transaction(async (tx) => {
    await tx
      .insert(paymentProviderSettings)
      .values({ code, enabled, checkedAt: checkedAt ?? null, updatedAt: now })
      .onConflictDoUpdate({
        target: paymentProviderSettings.code,
        set: { enabled, updatedAt: now, ...(checkedAt ? { checkedAt } : {}) },
      });
    if (!enabled) return [];
    // Checked after the upsert locked the PayPal row, so a branch PATCH (which reads that row FOR SHARE) cannot slip past.
    if (code === 'paypal') {
      const tooFar = await tx
        .select({ id: branches.id, slug: branches.slug, nameI18n: branches.nameI18n, maxAdvanceDays: branches.maxAdvanceDays })
        .from(branches)
        .where(gt(branches.maxAdvanceDays, PAYPAL_MAX_ADVANCE_DAYS))
        .orderBy(asc(branches.displayOrder));
      if (tooFar.length) {
        throw new ConflictError('CONFLICT', `PayPal needs every branch's booking window at ${PAYPAL_MAX_ADVANCE_DAYS} days or less.`, {
          reason: PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED,
          maxAdvanceDays: PAYPAL_MAX_ADVANCE_DAYS,
          branches: tooFar.map((b) => ({ id: b.id, slug: b.slug, nameKo: b.nameI18n.ko || b.slug, maxAdvanceDays: b.maxAdvanceDays })),
        });
      }
    }
    return tx
      .update(paymentProviderSettings)
      .set({ enabled: false, updatedAt: now })
      .where(and(ne(paymentProviderSettings.code, code), eq(paymentProviderSettings.enabled, true)))
      .returning({ code: paymentProviderSettings.code });
  });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'PAYMENT_PROVIDER_UPDATE',
    targetType: 'PAYMENT_PROVIDER',
    targetId: code,
    changes: { enabled: { before: !enabled, after: enabled } },
  });
  for (const other of switchedOff) {
    await writeActivityLog(db, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'PAYMENT_PROVIDER_UPDATE',
      targetType: 'PAYMENT_PROVIDER',
      targetId: other.code,
      details: `Switched off because ${code} was switched on (one provider at a time)`,
      changes: { enabled: { before: true, after: false } },
    });
  }
  return (await listProviderSettings(db, checks)).find((p) => p.code === code)!;
}

/** The provider-specific half of a deposit checkout response. */
export const checkout = (
  provider: 'paypal' | 'stripe',
  order: { orderId: string; clientSecret?: string },
  amount: string,
  /** Set when the order only saves the card: when the hold will be placed (the id is then a SetupIntent). */
  holdAt: Date | null = null,
) => ({
  paypal: provider === 'paypal' ? { orderId: order.orderId, currency: 'USD' as const, amount } : null,
  stripe:
    provider === 'stripe'
      ? {
          paymentIntentId: order.orderId,
          clientSecret: order.clientSecret ?? '',
          currency: 'USD' as const,
          amount,
          holdAt: holdAt ? holdAt.toISOString() : null,
        }
      : null,
});
