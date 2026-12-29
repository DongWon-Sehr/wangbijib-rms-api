import { and, asc, desc, eq, gt, gte, ilike, inArray, isNotNull, lte, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { isVisitDone, VISIT_DONE_AFTER_MS } from '../../config/constants.js';
import type { Db } from '../../infra/db/client.js';
import {
  branches,
  DEPOSIT_STATUSES,
  DISPLAY_STATUSES,
  emailLogs,
  outboxJobs,
  reservationPayments,
  reservationReads,
  RESERVATION_STATUSES,
  reservations,
  slotDefaults,
  slotOverrides,
  isStaffVisibleStatus,
  PAYMENT_JOB_TYPES,
  STAFF_VISIBLE_STATUSES,
  telegramLogs,
  toPaymentJobType,
  type DepositStatus,
  type DisplayStatus,
  type StaffVisibleStatus,
} from '../../infra/db/schema/index.js';
import { NotFoundError, ValidationError } from '../../infra/http/errors.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import { suggestEmailCorrection } from '../notifications/email-typo.js';
import { loadFirstTelegramJobAt } from '../notifications/outbox.js';
import {
  deriveEmailBounceStatus,
  deriveTelegramStatus,
  type DerivedEmailBounceStatus,
  type DerivedTelegramStatus,
} from '../notifications/status-helper.js';
import { loadEffectiveSlots } from '../slots/effective.js';
import { formatKstDate, toHHMM } from '../slots/policy.js';
import { openPaxIncrease } from '../payments/policy.js';
import { autoCancelsWhenUnpaid } from '../payments/jobs.js';

type PendingPaxChange = (NonNullable<ReturnType<typeof openPaxIncrease>> & { cancelsIfUnpaid: boolean }) | null;

// The console says "auto-cancelled" only when the deadline really cancels the reservation (autoCancelsWhenUnpaid).
async function withCancelFlag(db: Pick<Db, 'select'>, reservationId: string, pending: ReturnType<typeof openPaxIncrease>): Promise<PendingPaxChange> {
  return pending && { ...pending, cancelsIfUnpaid: await autoCancelsWhenUnpaid(db, reservationId) };
}

const TELEGRAM_FILTER_STATUSES = ['PENDING', 'SENT', 'PARTIAL_FAILED', 'FAILED', 'SKIPPED'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveAllowedBranchFilter(
  principal: AdminPrincipal,
  branchIdsCsv?: string,
  singleBranchId?: string,
): string[] {
  const requested: string[] = [];
  if (singleBranchId) requested.push(singleBranchId);
  if (branchIdsCsv) {
    for (const part of branchIdsCsv.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!UUID_RE.test(trimmed)) {
        throw new ValidationError('Invalid branchIds parameter.', { field: 'branchIds' });
      }
      requested.push(trimmed);
    }
  }
  const uniqueRequested = [...new Set(requested)];
  if (!uniqueRequested.length) return principal.branchIds;

  for (const id of uniqueRequested) {
    assertBranchAccess(principal, id);
  }
  return uniqueRequested;
}

function parseCsvEnum<T extends string>(raw: string | undefined, allowed: readonly T[]): T[] {
  if (!raw) return [];
  const set = new Set<string>(allowed);
  const out: T[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!set.has(trimmed)) {
      throw new ValidationError(`Invalid filter value: ${trimmed}`);
    }
    out.push(trimmed as T);
  }
  return [...new Set(out)];
}

export function toDisplayStatus(status: StaffVisibleStatus, reservedAt: Date, now: Date): DisplayStatus {
  return status === 'CONFIRMED' && isVisitDone(reservedAt, now) ? 'VISITED' : status;
}

// status CSV -> SQL over display statuses: CONFIRMED = before visit + 10 min, VISITED = CONFIRMED after it (DB stays
// CONFIRMED). PENDING_PAYMENT/EXPIRED are accepted but dropped (old console URLs), so a filter of only hidden
// statuses matches nothing instead of everything.
function buildStatusFilter(raw: string | undefined, fallback: readonly DisplayStatus[], now: Date): SQL {
  const requested = parseCsvEnum<string>(raw, [...RESERVATION_STATUSES, 'VISITED']);
  const wanted = requested.length
    ? requested.filter((s): s is DisplayStatus => (DISPLAY_STATUSES as readonly string[]).includes(s))
    : fallback;
  const visitDoneBefore = new Date(now.getTime() - VISIT_DONE_AFTER_MS);
  const conds: SQL[] = [];
  const closed = wanted.filter((s) => s === 'NO_SHOW' || s === 'CANCELLED');
  if (closed.length) conds.push(inArray(reservations.status, closed));
  const before = wanted.includes('CONFIRMED');
  const after = wanted.includes('VISITED');
  if (before || after) {
    const confirmed = eq(reservations.status, 'CONFIRMED');
    if (before && after) conds.push(confirmed);
    else if (before) conds.push(and(confirmed, gt(reservations.reservedAt, visitDoneBefore))!);
    else conds.push(and(confirmed, lte(reservations.reservedAt, visitDoneBefore))!);
  }
  return conds.length ? or(...conds)! : sql`false`;
}

// Upcoming CONFIRMED visits (KST today+) sharing an email or phone, as in the legacy admin: past visits of repeat
// guests are not duplicates, and masked (anonymized) rows / empty legacy phones must never match each other.
function buildDuplicateSuspectExpr(branchIds: string[], todayKst: string): SQL {
  const branchList = sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`(${reservations.status} = 'CONFIRMED' AND ${reservations.reservedDate} >= ${todayKst}
    AND ${reservations.anonymizedAt} IS NULL AND EXISTS (
    SELECT 1 FROM reservations r2
    WHERE r2.id <> ${reservations.id}
      AND r2.branch_id IN (${branchList})
      AND r2.status = 'CONFIRMED'
      AND r2.reserved_date >= ${todayKst}
      AND r2.anonymized_at IS NULL
      AND (
        (${reservations.guestEmail} <> '' AND lower(r2.guest_email) = lower(${reservations.guestEmail}))
        OR (${reservations.guestPhone} <> '' AND r2.guest_phone = ${reservations.guestPhone})
      )
  ))`;
}

// SQL mirror of deriveTelegramStatus() (status-helper.ts): latest BRANCH/HQ log per target.
function buildTelegramStatusExpr(now: Date): SQL {
  return sql`(
    SELECT CASE
      WHEN count(*) = 0 THEN (
        SELECT CASE
          WHEN min(oj.created_at) IS NULL THEN 'SKIPPED'
          WHEN ${now.toISOString()}::timestamptz - min(oj.created_at) <= interval '60 seconds' THEN 'PENDING'
          ELSE 'FAILED'
        END
        FROM outbox_jobs oj
        WHERE oj.reservation_id = ${reservations.id} AND oj.job_type = 'TELEGRAM_SEND'
      )
      WHEN bool_or(latest.status = 'FAILED') AND bool_or(latest.status = 'SENT') THEN 'PARTIAL_FAILED'
      WHEN bool_or(latest.status = 'FAILED') THEN 'FAILED'
      WHEN bool_or(latest.status = 'SENT') THEN 'SENT'
      ELSE 'SKIPPED'
    END
    FROM (
      SELECT DISTINCT ON (tl.target_type) tl.status
      FROM telegram_logs tl
      WHERE tl.reservation_id = ${reservations.id}
        AND tl.target_type IN ('BRANCH', 'HQ')
      ORDER BY tl.target_type, tl.created_at DESC
    ) latest
  )`;
}

function buildBouncedExpr(): SQL {
  return sql`(
    SELECT el.status
    FROM email_logs el
    WHERE el.reservation_id = ${reservations.id}
      AND lower(el.recipient_email) = lower(${reservations.guestEmail})
    ORDER BY el.created_at DESC
    LIMIT 1
  ) = 'BOUNCED'`;
}

// Only an upcoming CONFIRMED reservation can wait for a branch-change answer; any other status hides a stale marker.
function transferRequestedIso(row: Pick<typeof reservations.$inferSelect, 'status' | 'transferRequestedAt'>) {
  return row.status === 'CONFIRMED' && row.transferRequestedAt ? row.transferRequestedAt.toISOString() : null;
}

/** Korean name of the branch offered in the mail that set each open marker (both store the same send time), by reservation id. */
async function loadTransferBranchNames(db: Db, rows: Array<typeof reservations.$inferSelect>) {
  const ids = rows.filter((r) => transferRequestedIso(r)).map((r) => r.id);
  if (!ids.length) return new Map<string, string>();
  const offers = await db
    .select({ reservationId: reservations.id, nameI18n: branches.nameI18n })
    .from(reservations)
    .innerJoin(emailLogs, and(eq(emailLogs.reservationId, reservations.id), eq(emailLogs.sentAt, reservations.transferRequestedAt)))
    .innerJoin(branches, eq(branches.id, emailLogs.altBranchId))
    .where(inArray(reservations.id, ids))
    .orderBy(asc(emailLogs.createdAt)); // the newest mail wins in the Map
  return new Map(offers.map((o) => [o.reservationId, o.nameI18n.ko ?? o.nameI18n.en]));
}

export function formatAdminSummary(
  row: typeof reservations.$inferSelect,
  branchNameKo: string,
  isRead: boolean,
  isDuplicateSuspect = false,
  derived?: {
    emailBounceStatus?: DerivedEmailBounceStatus;
    telegramStatus?: DerivedTelegramStatus;
    telegramLastSentAt?: string | null;
    pendingPaxChange?: PendingPaxChange;
    transferRequestedBranchNameKo?: string | undefined;
  },
) {
  // Safety net: an unpaid hold never leaves an admin endpoint (also narrows status for the response schema).
  if (!isStaffVisibleStatus(row.status)) throw new NotFoundError('Reservation not found.');
  return {
    id: row.id,
    reservationCode: row.reservationCode,
    branchId: row.branchId,
    branchNameKo,
    reservedDate: row.reservedDate,
    slotTime: toHHMM(row.slotTime),
    pax: row.pax,
    guestName: row.guestName,
    guestEmail: row.guestEmail,
    guestPhone: row.guestPhone,
    guestCountryCode: row.guestCountryCode,
    status: row.status,
    displayStatus: toDisplayStatus(row.status, row.reservedAt, new Date()),
    depositStatus: row.depositStatus,
    totalAuthorizedAmountUsd: row.depositStatus === 'AUTHORIZED' ? Number(row.depositAmount) : 0,
    depositAmountUsd: Number(row.depositAmount),
    depositDueAt: row.depositStatus === 'DEPOSIT_PENDING' && row.depositDueAt ? row.depositDueAt.toISOString() : null,
    depositCapturedAmountUsd: null as number | null,
    depositExpiresAt: null as string | null,
    isRead,
    isDuplicateSuspect,
    emailBounceStatus: derived?.emailBounceStatus ?? ('NONE' as const),
    telegramStatus: derived?.telegramStatus ?? ('SKIPPED' as const),
    telegramLastSentAt: derived?.telegramLastSentAt ?? (null as string | null),
    transferRequestedAt: transferRequestedIso(row),
    transferRequestedBranchNameKo: derived?.transferRequestedBranchNameKo ?? null,
    pendingPaxChange: derived?.pendingPaxChange ?? null,
    version: row.version,
    notes: row.notes,
    promoText: row.promoText,
    internalNotes: row.internalNotes,
    privateNotes: row.privateNotes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listAdminReservations(
  db: Db,
  principal: AdminPrincipal,
  query: {
    branchIds?: string;
    branchId?: string;
    dateType: 'reserved' | 'created';
    dateFrom?: string;
    dateTo?: string;
    status?: string;
    depositStatus?: string;
    search?: string;
    unreadOnly?: boolean;
    duplicatesOnly?: boolean;
    emailBounceStatus?: 'BOUNCED' | 'CORRECTED' | 'NONE';
    telegramStatus?: string;
    transferRequested?: boolean;
    sortBy: 'reservedAt' | 'createdAt' | 'pax';
    sortOrder: 'asc' | 'desc';
    page: number;
    pageSize: number;
  },
) {
  const allowedBranches = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
  if (!allowedBranches.length) {
    return {
      data: [],
      meta: {
        page: query.page,
        pageSize: query.pageSize,
        total: 0,
        totalPages: 0,
        duplicateCount: 0,
        bouncedCount: 0,
      },
    };
  }

  const conditions: SQL[] = [inArray(reservations.branchId, allowedBranches)];
  // The duplicate chip/filter ignores the date range (it is already "upcoming visits"), like the legacy admin.
  const dateConds: SQL[] = [];

  if (query.dateType === 'reserved') {
    if (query.dateFrom) dateConds.push(gte(reservations.reservedDate, query.dateFrom));
    if (query.dateTo) dateConds.push(lte(reservations.reservedDate, query.dateTo));
  } else {
    if (query.dateFrom) {
      dateConds.push(gte(reservations.createdAt, new Date(`${query.dateFrom}T00:00:00+09:00`)));
    }
    if (query.dateTo) {
      dateConds.push(lte(reservations.createdAt, new Date(`${query.dateTo}T23:59:59.999+09:00`)));
    }
  }

  conditions.push(buildStatusFilter(query.status, DISPLAY_STATUSES, new Date()));

  const depositStatuses = parseCsvEnum<DepositStatus>(query.depositStatus, DEPOSIT_STATUSES);
  if (depositStatuses.length) conditions.push(inArray(reservations.depositStatus, depositStatuses));

  const trimmedSearch = query.search?.trim();
  if (trimmedSearch) {
    conditions.push(ilike(reservations.searchText, `%${trimmedSearch}%`));
  }

  const now = new Date();
  const telegramStatuses = parseCsvEnum(query.telegramStatus, TELEGRAM_FILTER_STATUSES);
  if (telegramStatuses.length) {
    conditions.push(
      sql`${buildTelegramStatusExpr(now)} IN (${sql.join(
        telegramStatuses.map((v) => sql`${v}`),
        sql`, `,
      )})`,
    );
  }

  if (query.transferRequested) {
    conditions.push(eq(reservations.status, 'CONFIRMED'), isNotNull(reservations.transferRequestedAt));
  }

  if (query.unreadOnly) {
    const readRows = await db
      .select({ reservationId: reservationReads.reservationId })
      .from(reservationReads)
      .where(eq(reservationReads.userId, principal.id));
    if (readRows.length) {
      conditions.push(
        notInArray(
          reservations.id,
          readRows.map((r) => r.reservationId),
        ),
      );
    }
  }

  const baseWhereClause = and(...conditions, ...dateConds);
  const undatedWhereClause = and(...conditions);
  const dupExpr = buildDuplicateSuspectExpr(principal.branchIds, formatKstDate(now));
  const bouncedExpr = buildBouncedExpr();

  const rowConds: SQL[] = [(query.duplicatesOnly ? undatedWhereClause : baseWhereClause)!];
  if (query.duplicatesOnly) rowConds.push(dupExpr);
  if (query.emailBounceStatus === 'BOUNCED') rowConds.push(bouncedExpr);
  const rowsWhereClause = and(...rowConds);

  const sortCol =
    query.sortBy === 'createdAt'
      ? reservations.createdAt
      : query.sortBy === 'pax'
        ? reservations.pax
        : reservations.reservedAt;
  const orderExpr = query.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol);

  const [[{ baseTotal, bouncedCount }], [{ duplicateCount }]] = (await Promise.all([
    db
      .select({
        baseTotal: sql<number>`count(*)::int`,
        bouncedCount: sql<number>`count(*) FILTER (WHERE ${bouncedExpr})::int`,
      })
      .from(reservations)
      .where(baseWhereClause),
    db
      .select({ duplicateCount: sql<number>`count(*)::int` })
      .from(reservations)
      .where(and(undatedWhereClause, dupExpr)),
  ])) as [[{ baseTotal: number; bouncedCount: number }], [{ duplicateCount: number }]];

  const total =
    query.duplicatesOnly && query.emailBounceStatus === 'BOUNCED'
      ? ((await db
          .select({ c: sql<number>`count(*)::int` })
          .from(reservations)
          .where(rowsWhereClause)) as [{ c: number }])[0].c
      : query.duplicatesOnly
        ? duplicateCount
        : query.emailBounceStatus === 'BOUNCED'
          ? bouncedCount
          : baseTotal;

  const offset = (query.page - 1) * query.pageSize;
  const rows = await db
    .select({
      reservation: reservations,
      branchNameI18n: branches.nameI18n,
      isDuplicateSuspect: sql<boolean>`${dupExpr}`,
      depositExpiresAt: sql<Date | string | null>`(
        SELECT rp.expires_at FROM reservation_payments rp
        WHERE rp.reservation_id = ${reservations.id} AND rp.status = 'AUTHORIZED'
        LIMIT 1
      )`,
      depositCapturedAmountUsd: sql<string | null>`(
        SELECT sum(rp.captured_amount) FROM reservation_payments rp
        WHERE rp.reservation_id = ${reservations.id}
      )`,
    })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(rowsWhereClause)
    .orderBy(orderExpr, desc(reservations.createdAt))
    .limit(query.pageSize)
    .offset(offset);

  const readSet = new Set<string>();
  const emailLogsByRes = new Map<string, Array<typeof emailLogs.$inferSelect>>();
  const tgLogsByRes = new Map<string, Array<typeof telegramLogs.$inferSelect>>();
  let tgJobAt = new Map<string, Date>();
  let transferBranchNames = new Map<string, string>();
  let paxRequests: Array<typeof reservationPayments.$inferSelect> = [];
  if (rows.length) {
    const rowIds = rows.map((r) => r.reservation.id);
    paxRequests = await db
      .select()
      .from(reservationPayments)
      .where(
        and(
          inArray(reservationPayments.reservationId, rowIds),
          eq(reservationPayments.paymentKind, 'INCREMENTAL'),
          eq(reservationPayments.status, 'CREATED'),
        ),
      );
    const [reads, eLogs, tLogs, jobAt, offeredNames] = await Promise.all([
      db
        .select({ reservationId: reservationReads.reservationId })
        .from(reservationReads)
        .where(
          and(
            eq(reservationReads.userId, principal.id),
            inArray(reservationReads.reservationId, rowIds),
          ),
        ),
      db.select().from(emailLogs).where(inArray(emailLogs.reservationId, rowIds)),
      db.select().from(telegramLogs).where(inArray(telegramLogs.reservationId, rowIds)),
      loadFirstTelegramJobAt(db, rowIds),
      loadTransferBranchNames(db, rows.map((r) => r.reservation)),
    ]);
    tgJobAt = jobAt;
    transferBranchNames = offeredNames;
    for (const r of reads) readSet.add(r.reservationId);
    for (const e of eLogs) {
      if (!e.reservationId) continue;
      const arr = emailLogsByRes.get(e.reservationId) ?? [];
      arr.push(e);
      emailLogsByRes.set(e.reservationId, arr);
    }
    for (const t of tLogs) {
      if (!t.reservationId) continue;
      const arr = tgLogsByRes.get(t.reservationId) ?? [];
      arr.push(t);
      tgLogsByRes.set(t.reservationId, arr);
    }
  }

  // One lookup per open request only (few rows), not per listed reservation.
  const pendingPax = await Promise.all(
    rows.map((r) => withCancelFlag(db, r.reservation.id, openPaxIncrease(paxRequests.filter((p) => p.reservationId === r.reservation.id), r.reservation, null))),
  );
  return {
    data: rows.map((r, i) => {
      const eStatus = deriveEmailBounceStatus(
        r.reservation.guestEmail,
        emailLogsByRes.get(r.reservation.id) ?? [],
      );
      const tg = deriveTelegramStatus(
        tgLogsByRes.get(r.reservation.id) ?? [],
        tgJobAt.get(r.reservation.id) ?? null,
        now,
      );
      return {
        ...formatAdminSummary(
          r.reservation,
          r.branchNameI18n.ko ?? r.branchNameI18n.en,
          readSet.has(r.reservation.id),
          Boolean(r.isDuplicateSuspect),
          {
            emailBounceStatus: eStatus,
            telegramStatus: tg.status,
            telegramLastSentAt: tg.lastSentAt,
            pendingPaxChange: pendingPax[i] ?? null,
            transferRequestedBranchNameKo: transferBranchNames.get(r.reservation.id),
          },
        ),
        depositExpiresAt: r.depositExpiresAt ? new Date(r.depositExpiresAt).toISOString() : null,
        depositCapturedAmountUsd: r.depositCapturedAmountUsd != null ? Number(r.depositCapturedAmountUsd) : null,
      };
    }),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
      duplicateCount,
      bouncedCount,
    },
  };
}

/** Legacy-style duplicate groups: upcoming duplicate suspects joined transitively by shared email or phone. */
export async function listDuplicateGroups(
  db: Db,
  principal: AdminPrincipal,
  query: { branchIds?: string | undefined; branchId?: string | undefined },
) {
  const allowed = new Set(resolveAllowedBranchFilter(principal, query.branchIds, query.branchId));
  if (!allowed.size) return { data: [] };
  // Group over every accessible branch so a pair split by the branch filter stays together.
  const rows = await db
    .select({ reservation: reservations, branchNameI18n: branches.nameI18n })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        inArray(reservations.branchId, principal.branchIds),
        buildDuplicateSuspectExpr(principal.branchIds, formatKstDate(new Date())),
      ),
    )
    .orderBy(asc(reservations.reservedAt), asc(reservations.createdAt))
    .limit(2000); // shortcut: caps an abnormal flood of suspects; real counts are a handful

  // Union-find over contact keys (same normalisation as buildDuplicateSuspectExpr).
  const parent = rows.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const keyOwner = new Map<string, number>();
  const keyCount = new Map<string, number>();
  const keysOf = (r: typeof reservations.$inferSelect) => [
    ...(r.guestEmail ? [`e:${r.guestEmail.toLowerCase()}`] : []),
    ...(r.guestPhone ? [`p:${r.guestPhone}`] : []),
  ];
  rows.forEach(({ reservation }, i) => {
    for (const k of keysOf(reservation)) {
      keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
      const owner = keyOwner.get(k);
      if (owner === undefined) keyOwner.set(k, i);
      else parent[find(i)] = find(owner);
    }
  });
  const groups = new Map<number, number[]>();
  rows.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));

  const transferBranchNames = await loadTransferBranchNames(db, rows.map((r) => r.reservation));
  const data = [];
  for (const members of groups.values()) {
    const rs = members.map((i) => rows[i]!);
    if (rs.length < 2 || !rs.some((r) => allowed.has(r.reservation.branchId))) continue;
    const shared = [...new Set(rs.flatMap((r) => keysOf(r.reservation)))].filter((k) => (keyCount.get(k) ?? 0) > 1);
    data.push({
      key: rs[0]!.reservation.id,
      matchedEmails: [...new Set(rs.map((r) => r.reservation.guestEmail).filter((e) => shared.includes(`e:${e.toLowerCase()}`)))],
      matchedPhones: shared.filter((k) => k.startsWith('p:')).map((k) => k.slice(2)),
      reservations: rs.map((r) =>
        formatAdminSummary(r.reservation, r.branchNameI18n.ko ?? r.branchNameI18n.en, false, true, {
          transferRequestedBranchNameKo: transferBranchNames.get(r.reservation.id),
        }),
      ),
    });
  }
  return { data };
}

const maxIso = (ds: Array<Date | null>): string | null => {
  const ms = ds.filter((d): d is Date => d !== null).map((d) => d.getTime());
  return ms.length ? new Date(Math.max(...ms)).toISOString() : null;
};

export async function getAdminReservationDetail(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
) {
  const [row] = await db
    .select({
      reservation: reservations,
      branchNameI18n: branches.nameI18n,
    })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(eq(reservations.id, reservationId))
    .limit(1);

  if (!row || !isStaffVisibleStatus(row.reservation.status)) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, row.reservation.branchId);

  const [readRow] = await db
    .select({ readAt: reservationReads.readAt })
    .from(reservationReads)
    .where(
      and(
        eq(reservationReads.userId, principal.id),
        eq(reservationReads.reservationId, row.reservation.id),
      ),
    )
    .limit(1);

  const linkedIds = [
    row.reservation.transferredFromReservationId,
    row.reservation.transferredToReservationId,
  ].filter((id): id is string => Boolean(id));

  const linkedMap = new Map<
    string,
    { id: string; reservationCode: string; branchId: string; branchNameKo: string }
  >();
  if (linkedIds.length) {
    const linkedRows = await db
      .select({
        id: reservations.id,
        reservationCode: reservations.reservationCode,
        branchId: reservations.branchId,
        nameI18n: branches.nameI18n,
      })
      .from(reservations)
      .innerJoin(branches, eq(branches.id, reservations.branchId))
      .where(inArray(reservations.id, linkedIds));
    for (const l of linkedRows) {
      linkedMap.set(l.id, {
        id: l.id,
        reservationCode: l.reservationCode,
        branchId: l.branchId,
        branchNameKo: l.nameI18n.ko ?? l.nameI18n.en,
      });
    }
  }

  const [eLogs, tLogs, pLogs, depositJobs, tgJobAt, transferBranchNames] = await Promise.all([
    db
      .select()
      .from(emailLogs)
      .where(eq(emailLogs.reservationId, row.reservation.id))
      .orderBy(desc(emailLogs.createdAt)),
    db
      .select()
      .from(telegramLogs)
      .where(eq(telegramLogs.reservationId, row.reservation.id))
      .orderBy(desc(telegramLogs.createdAt)),
    db
      .select()
      .from(reservationPayments)
      .where(eq(reservationPayments.reservationId, row.reservation.id))
      .orderBy(desc(reservationPayments.createdAt)),
    db
      .select()
      .from(outboxJobs)
      .where(
        and(
          eq(outboxJobs.reservationId, row.reservation.id),
          inArray(outboxJobs.jobType, PAYMENT_JOB_TYPES),
        ),
      )
      // Latest activity first: a re-run DEAD job moves to the top, so depositJobs[0] is the current money job.
      .orderBy(desc(outboxJobs.updatedAt)),
    loadFirstTelegramJobAt(db, [row.reservation.id]),
    loadTransferBranchNames(db, [row.reservation]),
  ]);

  const eStatus = deriveEmailBounceStatus(row.reservation.guestEmail, eLogs);
  const tg = deriveTelegramStatus(tLogs, tgJobAt.get(row.reservation.id) ?? null, new Date());
  const activePayment = pLogs.find((p) => p.status === 'AUTHORIZED');
  const pendingPaxChange = await withCancelFlag(db, row.reservation.id, openPaxIncrease(pLogs, row.reservation, null));

  const base = formatAdminSummary(
    row.reservation,
    row.branchNameI18n.ko ?? row.branchNameI18n.en,
    Boolean(readRow),
    false,
    {
      emailBounceStatus: eStatus,
      telegramStatus: tg.status,
      telegramLastSentAt: tg.lastSentAt,
      pendingPaxChange,
      transferRequestedBranchNameKo: transferBranchNames.get(row.reservation.id),
    },
  );

  return {
    ...base,
    depositExpiresAt: activePayment?.expiresAt ? activePayment.expiresAt.toISOString() : null,
    depositCapturedAmountUsd: pLogs.some((p) => p.capturedAmount != null)
      ? pLogs.reduce((sum, p) => sum + Number(p.capturedAmount ?? 0), 0)
      : null,
    suggestedEmail: suggestEmailCorrection(row.reservation.guestEmail),
    transferredFrom: row.reservation.transferredFromReservationId
      ? (linkedMap.get(row.reservation.transferredFromReservationId) ?? null)
      : null,
    transferredTo: row.reservation.transferredToReservationId
      ? (linkedMap.get(row.reservation.transferredToReservationId) ?? null)
      : null,
    payments: pLogs.map((p) => ({
      id: p.id,
      provider: principal.role === 'ADMIN' ? p.provider : null,
      cardBrand: p.cardBrand,
      cardLast4: p.cardLast4,
      paymentKind: p.paymentKind,
      orderId: p.orderId,
      authorizationId: p.authorizationId,
      captureId: p.captureId,
      refundId: p.refundId,
      authorizedAmountUsd: Number(p.authorizedAmount),
      capturedAmountUsd: p.capturedAmount != null ? Number(p.capturedAmount) : null,
      refundedAmountUsd: p.refundedAmount != null ? Number(p.refundedAmount) : null,
      providerFeeUsd: p.providerFee != null ? Number(p.providerFee) : null,
      netAmountUsd: p.netAmount != null ? Number(p.netAmount) : null,
      refundedFeeUsd: p.refundedFee != null ? Number(p.refundedFee) : null,
      penaltyRate: p.penaltyRate,
      captureReason: p.captureReason,
      currency: p.currency,
      status: p.status,
      authorizedAt: p.authorizedAt ? p.authorizedAt.toISOString() : null,
      expiresAt: p.expiresAt ? p.expiresAt.toISOString() : null,
      capturedAt: p.capturedAt ? p.capturedAt.toISOString() : null,
      voidedAt: p.voidedAt ? p.voidedAt.toISOString() : null,
      refundedAt: p.refundedAt ? p.refundedAt.toISOString() : null,
      createdAt: p.createdAt.toISOString(),
    })),
    depositJobs: depositJobs.map((j) => ({
      id: j.id,
      paymentId: j.paymentId,
      paymentJobType: toPaymentJobType(j.jobType)!,
      status: j.status,
      attempts: j.attempts,
      nextAttemptAt: j.nextAttemptAt.toISOString(),
      lastError: j.lastError,
      createdAt: j.createdAt.toISOString(),
      updatedAt: j.updatedAt.toISOString(),
    })),
    // Everyone sees when we last sent; the raw logs are trimmed for non-super admins at the route (see routes.ts).
    lastEmailSentAt: maxIso(eLogs.map((l) => l.sentAt)),
    lastTelegramSentAt: maxIso(tLogs.map((l) => l.sentAt)),
    branchTelegramChannelUnset: tLogs.find((l) => l.targetType === 'BRANCH')?.status === 'SKIPPED',
    emailLogs: eLogs.map((l) => ({
      id: l.id,
      templateId: l.templateId,
      systemTemplateCode: l.systemTemplateCode,
      altBranchId: l.altBranchId,
      recipientEmail: l.recipientEmail,
      subject: l.subject,
      provider: l.provider,
      providerMessageId: l.providerMessageId,
      status: l.status,
      errorMessage: l.errorMessage,
      sentAt: l.sentAt ? l.sentAt.toISOString() : null,
      bouncedAt: l.bouncedAt ? l.bouncedAt.toISOString() : null,
      createdAt: l.createdAt.toISOString(),
    })),
    telegramLogs: tLogs.map((l) => ({
      id: l.id,
      targetType: l.targetType,
      eventType: l.eventType,
      status: l.status,
      errorMessage: l.errorMessage,
      sentAt: l.sentAt ? l.sentAt.toISOString() : null,
      createdAt: l.createdAt.toISOString(),
    })),
  };
}

// read_at moves to now on every read (DB clock, same as activity_logs.created_at): the header 예약 알림 feed
// treats an event after read_at as unread, so re-opening a changed reservation must clear it again.
export async function markReservationRead(
  db: Db,
  principal: AdminPrincipal,
  reservationId: string,
): Promise<{ reservationId: string; isRead: true; readAt: string }> {
  const [res] = await db
    .select({ id: reservations.id, branchId: reservations.branchId, status: reservations.status })
    .from(reservations)
    .where(eq(reservations.id, reservationId))
    .limit(1);
  if (!res || !isStaffVisibleStatus(res.status)) throw new NotFoundError('Reservation not found.');
  assertBranchAccess(principal, res.branchId);

  const [row] = await db
    .insert(reservationReads)
    .values({ userId: principal.id, reservationId: res.id, readAt: sql`now()` })
    .onConflictDoUpdate({
      target: [reservationReads.userId, reservationReads.reservationId],
      set: { readAt: sql`now()` },
    })
    .returning({ readAt: reservationReads.readAt });

  return { reservationId: res.id, isRead: true, readAt: row!.readAt.toISOString() };
}

/** Marks every staff-visible reservation in the caller's (optionally narrowed) branches as read for this admin. */
export async function markAllReservationsRead(
  db: Db,
  principal: AdminPrincipal,
  branchIdsCsv: string | undefined,
): Promise<{ markedCount: number }> {
  const allowedBranches = resolveAllowedBranchFilter(principal, branchIdsCsv);
  if (!allowedBranches.length) return { markedCount: 0 };
  const scope = sql`r.branch_id IN (${sql.join(allowedBranches.map((id) => sql`${id}`), sql`, `)})
      AND r.status IN (${sql.join(STAFF_VISIBLE_STATUSES.map((s) => sql`${s}`), sql`, `)})`;
  // Already-read rows move to now too (clears later 예약 알림 events); markedCount stays "newly read".
  await db.execute(sql`
    UPDATE reservation_reads rr SET read_at = now()
    FROM reservations r
    WHERE rr.user_id = ${principal.id}::uuid AND rr.reservation_id = r.id AND ${scope}
  `);
  const result = await db.execute(sql`
    INSERT INTO reservation_reads (user_id, reservation_id, read_at)
    SELECT ${principal.id}::uuid, r.id, now()
    FROM reservations r
    WHERE ${scope}
    ON CONFLICT DO NOTHING
  `);
  return { markedCount: result.count };
}

function diffDaysInclusive(dateFrom: string, dateTo: string): number {
  const a = new Date(`${dateFrom}T00:00:00Z`).getTime();
  const b = new Date(`${dateTo}T00:00:00Z`).getTime();
  return Math.floor((b - a) / (24 * 60 * 60 * 1000)) + 1;
}

export async function getAdminCalendar(
  db: Db,
  principal: AdminPrincipal,
  query: {
    view: 'month' | 'week' | 'day';
    dateFrom: string;
    dateTo: string;
    branchIds?: string;
    branchId?: string;
    status?: string;
    now: Date;
  },
) {
  const daysSpan = diffDaysInclusive(query.dateFrom, query.dateTo);
  const maxSpan = query.view === 'month' ? 42 : query.view === 'week' ? 7 : 1;
  if (daysSpan < 1 || daysSpan > maxSpan) {
    throw new ValidationError(
      `Invalid date range for view=${query.view} (max ${maxSpan} day(s)).`,
      { field: 'dateTo' },
    );
  }

  const allowedBranches = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
  if (!allowedBranches.length) {
    return { view: query.view, dateFrom: query.dateFrom, dateTo: query.dateTo, days: [] };
  }

  const statusFilter = buildStatusFilter(query.status, ['CONFIRMED', 'VISITED', 'NO_SHOW'], query.now);

  const [resRows, branchRows, defaultRows, overrideRows] = await Promise.all([
    db
      .select({
        reservation: reservations,
        branchNameI18n: branches.nameI18n,
      })
      .from(reservations)
      .innerJoin(branches, eq(branches.id, reservations.branchId))
      .where(
        and(
          inArray(reservations.branchId, allowedBranches),
          gte(reservations.reservedDate, query.dateFrom),
          lte(reservations.reservedDate, query.dateTo),
          statusFilter,
        ),
      )
      .orderBy(asc(reservations.reservedDate), asc(reservations.slotTime)),
    db
      .select({ id: branches.id, nameI18n: branches.nameI18n })
      .from(branches)
      .where(inArray(branches.id, allowedBranches)),
    db
      .select({
        branchId: slotDefaults.branchId,
        slotTime: slotDefaults.slotTime,
        capacity: slotDefaults.capacity,
      })
      .from(slotDefaults)
      .where(inArray(slotDefaults.branchId, allowedBranches)),
    db
      .select({
        branchId: slotOverrides.branchId,
        overrideDate: slotOverrides.overrideDate,
        slotTime: slotOverrides.slotTime,
        capacity: slotOverrides.capacity,
      })
      .from(slotOverrides)
      .where(
        and(
          inArray(slotOverrides.branchId, allowedBranches),
          gte(slotOverrides.overrideDate, query.dateFrom),
          lte(slotOverrides.overrideDate, query.dateTo),
        ),
      ),
  ]);

  const branchNameMap = new Map(branchRows.map((b) => [b.id, b.nameI18n.ko ?? b.nameI18n.en]));

  if (query.view === 'month') {
    const overrideSet = new Set(overrideRows.map((o) => `${o.overrideDate}:${o.branchId}`));

    const byDate = new Map<
      string,
      {
        date: string;
        totalReservations: number;
        totalPax: number;
        branches: Map<
          string,
          {
            branchId: string;
            branchNameKo: string;
            confirmedCount: number;
            noShowCount: number;
            cancelledCount: number;
            totalPax: number;
            authorizedDepositCount: number;
            bookedTeams: number;
            slotCapacity: number;
            hasSlotOverride: boolean;
          }
        >;
      }
    >();

    // Every date x branch in range, capacity = sum of effective slots (hours, holidays, overrides).
    const effective = await loadEffectiveSlots(db, allowedBranches, query.dateFrom, query.dateTo, query.now);
    for (const e of effective) {
      let day = byDate.get(e.date);
      if (!day) {
        day = { date: e.date, totalReservations: 0, totalPax: 0, branches: new Map() };
        byDate.set(e.date, day);
      }
      day.branches.set(e.branchId, {
        branchId: e.branchId,
        branchNameKo: branchNameMap.get(e.branchId) ?? '',
        confirmedCount: 0,
        noShowCount: 0,
        cancelledCount: 0,
        totalPax: 0,
        authorizedDepositCount: 0,
        bookedTeams: 0,
        slotCapacity: e.slots.reduce((sum, x) => sum + x.effectiveCapacity, 0),
        hasSlotOverride: overrideSet.has(`${e.date}:${e.branchId}`),
      });
    }

    for (const { reservation: r } of resRows) {
      const day = byDate.get(r.reservedDate);
      const b = day?.branches.get(r.branchId);
      if (!day || !b) continue;
      day.totalReservations += 1;
      day.totalPax += r.pax;
      if (r.status === 'CONFIRMED') b.confirmedCount += 1;
      else if (r.status === 'NO_SHOW') b.noShowCount += 1;
      else if (r.status === 'CANCELLED') b.cancelledCount += 1;
      b.totalPax += r.pax;
      if (r.depositStatus === 'AUTHORIZED') b.authorizedDepositCount += 1;
      if (r.status === 'CONFIRMED') b.bookedTeams += 1;
    }

    const days = Array.from(byDate.values())
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((d) => ({
        date: d.date,
        totalReservations: d.totalReservations,
        totalPax: d.totalPax,
        byBranch: Array.from(d.branches.values()),
      }));

    return { view: query.view, dateFrom: query.dateFrom, dateTo: query.dateTo, days };
  }

  // week / day view
  const readSet = new Set<string>();
  if (resRows.length) {
    const reads = await db
      .select({ reservationId: reservationReads.reservationId })
      .from(reservationReads)
      .where(
        and(
          eq(reservationReads.userId, principal.id),
          inArray(
            reservationReads.reservationId,
            resRows.map((r) => r.reservation.id),
          ),
        ),
      );
    for (const r of reads) readSet.add(r.reservationId);
  }

  const transferBranchNames = await loadTransferBranchNames(db, resRows.map((r) => r.reservation));

  const defaultCapMap = new Map<string, number>();
  for (const d of defaultRows) {
    const key = toHHMM(d.slotTime);
    defaultCapMap.set(key, (defaultCapMap.get(key) ?? 0) + d.capacity);
  }
  const overrideDateSlotMap = new Map<string, number>();
  for (const o of overrideRows) {
    const key = `${o.overrideDate}:${toHHMM(o.slotTime)}`;
    overrideDateSlotMap.set(key, (overrideDateSlotMap.get(key) ?? 0) + o.capacity);
  }

  const byDate = new Map<
    string,
    {
      date: string;
      totalReservations: number;
      totalPax: number;
      slots: Map<
        string,
        {
          slotTime: string;
          effectiveCapacity: number;
          bookedTeams: number;
          source: 'DEFAULT' | 'OVERRIDE';
          reservations: Array<Record<string, unknown>>;
        }
      >;
    }
  >();

  for (const { reservation: r, branchNameI18n } of resRows) {
    let day = byDate.get(r.reservedDate);
    if (!day) {
      day = { date: r.reservedDate, totalReservations: 0, totalPax: 0, slots: new Map() };
      byDate.set(r.reservedDate, day);
    }
    day.totalReservations += 1;
    day.totalPax += r.pax;

    const hhmm = toHHMM(r.slotTime);
    let slot = day.slots.get(hhmm);
    if (!slot) {
      const ovKey = `${r.reservedDate}:${hhmm}`;
      const hasOv = overrideDateSlotMap.has(ovKey);
      slot = {
        slotTime: hhmm,
        effectiveCapacity: hasOv
          ? (overrideDateSlotMap.get(ovKey) ?? 0)
          : (defaultCapMap.get(hhmm) ?? 0),
        bookedTeams: 0,
        source: hasOv ? 'OVERRIDE' : 'DEFAULT',
        reservations: [],
      };
      day.slots.set(hhmm, slot);
    }
    if (r.status === 'CONFIRMED') slot.bookedTeams += 1;
    slot.reservations.push({
      id: r.id,
      reservationCode: r.reservationCode,
      branchId: r.branchId,
      branchNameKo: branchNameI18n.ko ?? branchNameI18n.en,
      guestName: r.guestName,
      pax: r.pax,
      status: r.status,
      displayStatus: isStaffVisibleStatus(r.status) ? toDisplayStatus(r.status, r.reservedAt, query.now) : r.status,
      depositStatus: r.depositStatus,
      transferRequestedAt: transferRequestedIso(r),
      transferRequestedBranchNameKo: transferBranchNames.get(r.id) ?? null,
      isRead: readSet.has(r.id),
    });
  }

  const days = Array.from(byDate.values())
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((d) => ({
      date: d.date,
      totalReservations: d.totalReservations,
      totalPax: d.totalPax,
      slots: Array.from(d.slots.values()).sort((a, b) => (a.slotTime < b.slotTime ? -1 : 1)),
    }));

  return { view: query.view, dateFrom: query.dateFrom, dateTo: query.dateTo, days };
}
