import { and, asc, eq, gt, isNotNull, or, sql } from 'drizzle-orm';
import { VISIT_DONE_AFTER_MS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import { branches, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { getBookingPolicy } from '../admin-ops/booking-policy.js';
import type { Tx } from './repo.js';

export async function findReservationWithBranchById(dbOrTx: Db | Tx, reservationId: string) {
  const [row] = await dbOrTx
    .select({
      reservation: reservations,
      branch: branches,
    })
    .from(reservations)
    .innerJoin(branches, eq(reservations.branchId, branches.id))
    .where(eq(reservations.id, reservationId))
    .limit(1);

  if (!row) return null;

  let transferredToBranchNameI18n = null;
  if (row.reservation.transferredToReservationId) {
    const [dest] = await dbOrTx
      .select({ nameI18n: branches.nameI18n })
      .from(reservations)
      .innerJoin(branches, eq(reservations.branchId, branches.id))
      .where(eq(reservations.id, row.reservation.transferredToReservationId))
      .limit(1);
    transferredToBranchNameI18n = dest?.nameI18n ?? null;
  }

  // Only rows that ever held an authorization are customer-visible history (pending/abandoned orders are hidden),
  // plus a saved card still waiting for its hold.
  const payments = await dbOrTx
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, reservationId),
        or(isNotNull(reservationPayments.authorizationId), eq(reservationPayments.status, 'CARD_SAVED')),
      ),
    )
    .orderBy(asc(reservationPayments.createdAt));

  // Open replacement orders (not history): a party increase staff asked for shows on the manage page.
  const openIncrements = await dbOrTx
    .select()
    .from(reservationPayments)
    .where(
      and(
        eq(reservationPayments.reservationId, reservationId),
        eq(reservationPayments.paymentKind, 'INCREMENTAL'),
        eq(reservationPayments.status, 'CREATED'),
      ),
    );

  // Booking rules are shared by every branch (booking_policy); merged in so callers read them off the branch.
  const branch = { ...row.branch, ...(await getBookingPolicy(dbOrTx)) };
  return { ...row, branch, transferredToBranchNameI18n, payments, openIncrements };
}

export async function findReservationByCode(db: Db, reservationCode: string) {
  const [row] = await db
    .select()
    .from(reservations)
    .where(eq(reservations.reservationCode, reservationCode))
    .limit(1);
  return row ?? null;
}

export async function findUpcomingActiveReservationsByEmail(
  db: Db,
  normalizedEmail: string,
  now: Date,
) {
  return db
    .select({
      id: reservations.id,
      reservationCode: reservations.reservationCode,
      manageTokenVersion: reservations.manageTokenVersion,
      reservedDate: reservations.reservedDate,
      slotTime: reservations.slotTime,
      pax: reservations.pax,
      guestName: reservations.guestName,
      branchNameEn: sql<string>`${branches.nameI18n}->>'en'`,
      branchAddress: branches.address,
      branchGoogleLink: branches.googleMapLink,
      promoText: reservations.promoText,
      depositAmount: reservations.depositAmount,
      depositStatus: reservations.depositStatus,
      notes: reservations.notes,
    })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        sql`LOWER(${reservations.guestEmail}) = ${normalizedEmail}`,
        eq(reservations.status, 'CONFIRMED'),
        // Visit not passed yet (isVisitDone): unpaid holds, expired and past visits never get a link.
        gt(reservations.reservedAt, new Date(now.getTime() - VISIT_DONE_AFTER_MS)),
      ),
    )
    .orderBy(asc(reservations.reservedAt));
}
