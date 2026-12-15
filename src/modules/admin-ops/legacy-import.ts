// Console upload of the legacy GAS `reservation` sheet (data-model.md 8.4). Super admin only (route guard).
// The CSV lives only in memory for this request: never written to disk, DB or logs (security-rbac-and-privacy-policy.md 4.5).
import type { Db } from '../../infra/db/client.js';
import { branches } from '../../infra/db/schema/index.js';
import { DomainError, ValidationError } from '../../infra/http/errors.js';
import { importReservations, inTransaction, KrwRateRequiredError, PaxInputRequiredError, sheetFromCsv, type Rejected, type ReservationStats } from '../../scripts/migrate-legacy-lib.js';
import { writeActivityLog } from '../audit/activity-log.js';
import type { AdminPrincipal } from '../auth/session.js';
import { triggerOutboxImmediate } from '../notifications/outbox.js';
import type { NotificationRuntimeConfig } from '../notifications/service.js';

const REQUIRED_COLUMNS = ['id', 'branch_id', 'reservation_date', 'customer_name', 'pax', 'status'];
const CREATED_COLUMNS = ['booking_request_date', 'created_at'];

export interface LegacyReservationImportResult {
  mode: 'preview' | 'apply';
  rows: number;
  inserted: number;
  existing: number;
  rejected: Rejected[];
  paymentsInserted: number;
  byStatus: Record<string, number>;
  depositAmounts: { count: number; min: number | null; max: number | null; sum: number };
  krwSuspects: { row: number; id: string; amount: number; usd?: number }[];
  krwRateRequired: boolean;
  krwConverted: number;
  paxNeedsInput: { row: number; id: string; value: string }[];
  corrected: { row: number; id: string; from: string; to: string }[];
  phoneUnparsed: number;
  depositCorrections: ReservationStats['depositCorrections'];
  pastVisitDepositConfirm: number;
  privateNoteMarkers: ReservationStats['privateNoteMarkers'];
  legacyDepositPending: ReservationStats['legacyDepositPending'];
  legacyDepositManual: ReservationStats['legacyDepositManual'];
}

const actorOf = (p: AdminPrincipal) => ({ actorType: 'ADMIN' as const, actorId: p.id, actorEmail: p.email, actorName: p.name });

export async function importLegacyReservationsCsv(
  db: Db,
  principal: AdminPrincipal,
  csv: string,
  mode: 'preview' | 'apply',
  krwPerUsd?: number,
  paxOverrides?: Record<string, number>,
  notifications?: NotificationRuntimeConfig,
): Promise<LegacyReservationImportResult> {
  try {
    const result = await runImport(db, principal, csv, mode, krwPerUsd, paxOverrides, notifications);
    if (mode === 'apply' && notifications && result.legacyDepositPending.length) triggerOutboxImmediate(notifications.outbox);
    return result;
  } catch (e) {
    // A failed apply rolled back with its transaction, so record the failure on its own (preview is read-only: not logged).
    // Error code and details only (column names, legacy ids, counts, DB error code): never CSV content or guest PII.
    if (mode === 'apply') {
      const err = e instanceof DomainError ? e : null;
      await writeActivityLog(db, {
        ...actorOf(principal),
        action: 'LEGACY_RESERVATION_IMPORT',
        targetType: 'RESERVATION',
        targetSummary: '레거시 예약 가져오기 실패',
        changes: { code: err?.code ?? 'LEGACY_IMPORT_FAILED', ...(err?.details ? { details: err.details } : {}), ...(krwPerUsd ? { krwPerUsd } : {}) },
        details: err?.code ?? 'LEGACY_IMPORT_FAILED',
        status: 'FAILURE',
      });
    }
    throw e;
  }
}

async function runImport(
  db: Db,
  principal: AdminPrincipal,
  csv: string,
  mode: 'preview' | 'apply',
  krwPerUsd?: number,
  paxOverrides?: Record<string, number>,
  notifications?: NotificationRuntimeConfig,
): Promise<LegacyReservationImportResult> {
  if (csv.trim() === '') throw new ValidationError('CSV is empty.', undefined, 'LEGACY_CSV_EMPTY');
  const sheet = sheetFromCsv(csv);
  const headers = new Set(sheet.header);
  const missingColumns = REQUIRED_COLUMNS.filter((c) => !headers.has(c));
  if (!CREATED_COLUMNS.some((c) => headers.has(c))) missingColumns.push(CREATED_COLUMNS.join('|'));
  if (missingColumns.length) {
    throw new ValidationError('Required CSV columns are missing.', { missingColumns }, 'LEGACY_CSV_MISSING_COLUMNS');
  }
  if (!sheet.rows.length) throw new ValidationError('CSV has no data rows.', undefined, 'LEGACY_CSV_EMPTY');

  let r: Awaited<ReturnType<typeof importReservations>>;
  try {
    // preview = the same inserts rolled back, so DB constraint violations surface without writing anything.
    r = await inTransaction(db, mode === 'apply', async (tx) => {
      // No seed here: unknown branch_id rows are rejected.
      const slugById = new Map((await tx.select({ id: branches.id, slug: branches.slug }).from(branches)).map((b) => [b.id, b.slug]));
      const res = await importReservations(tx, sheet, slugById, { krwPerUsd, apply: mode === 'apply', paxOverrides, notifications });
      if (mode === 'apply') {
        await writeActivityLog(tx, {
          ...actorOf(principal),
          action: 'LEGACY_RESERVATION_IMPORT',
          targetType: 'RESERVATION',
          targetSummary: `레거시 예약 가져오기 · 신규 ${res.sheet.inserted}건 · 기존 ${res.sheet.existing}건 · 거부 ${res.sheet.rejected.length}건`,
          // Counts only: no CSV content or guest PII.
          changes: {
            rows: res.sheet.rows,
            inserted: res.sheet.inserted,
            existing: res.sheet.existing,
            rejected: res.sheet.rejected.length,
            paymentsInserted: res.stats.paymentsInserted,
            krwConverted: res.stats.krwConverted,
            depositCorrected: res.stats.depositCorrections.length,
            ...(res.stats.depositCorrections.length ? { depositCorrectedIds: res.stats.depositCorrections.map((c) => c.id) } : {}),
            privateNoteMarked: res.stats.privateNoteMarkers.length,
            ...(res.stats.privateNoteMarkers.length ? { privateNoteMarkedIds: res.stats.privateNoteMarkers.map((c) => c.id) } : {}),
            legacyDepositPending: res.stats.legacyDepositPending.length,
            ...(res.stats.legacyDepositPending.length ? { legacyDepositPendingIds: res.stats.legacyDepositPending.map((c) => c.id) } : {}),
            legacyDepositManual: res.stats.legacyDepositManual.length,
            ...(res.stats.legacyDepositManual.length ? { legacyDepositManualIds: res.stats.legacyDepositManual.map((c) => c.id) } : {}),
            ...(krwPerUsd ? { krwPerUsd } : {}),
          },
        });
      }
      return res;
    });
  } catch (e) {
    if (e instanceof PaxInputRequiredError) {
      throw new ValidationError('Rows with a phone number in pax need paxOverrides.', { ids: e.ids }, 'LEGACY_PAX_INPUT_REQUIRED');
    }
    if (e instanceof KrwRateRequiredError) {
      throw new ValidationError('KRW-suspect deposits need krwPerUsd to be converted.', { count: e.count }, 'LEGACY_KRW_RATE_REQUIRED');
    }
    // Driver errors embed query parameters (guest names, phones...): never rethrow/log them as-is.
    const cause = ((e as { cause?: unknown }).cause ?? e) as { code?: unknown; constraint_name?: unknown };
    const details = {
      ...(typeof cause.code === 'string' ? { dbCode: cause.code } : {}),
      ...(typeof cause.constraint_name === 'string' ? { constraint: cause.constraint_name } : {}),
    };
    throw new DomainError(422, 'LEGACY_IMPORT_FAILED', 'Import failed and was rolled back.', details);
  }

  const byStatus: Record<string, number> = {};
  for (const counts of Object.values(r.stats.byBranch)) {
    for (const [status, n] of Object.entries(counts)) byStatus[status] = (byStatus[status] ?? 0) + n;
  }
  const { count, min, max, sum } = r.stats.depositAmounts;
  return {
    mode,
    rows: r.sheet.rows,
    inserted: r.sheet.inserted,
    existing: r.sheet.existing,
    rejected: r.sheet.rejected,
    paymentsInserted: r.stats.paymentsInserted,
    byStatus,
    depositAmounts: { count, min, max, sum },
    krwSuspects: r.stats.krwSuspects,
    krwRateRequired: r.stats.krwRateRequired,
    krwConverted: r.stats.krwConverted,
    paxNeedsInput: r.stats.paxNeedsInput,
    corrected: r.stats.corrected,
    phoneUnparsed: r.stats.phoneUnparsed,
    depositCorrections: r.stats.depositCorrections,
    pastVisitDepositConfirm: r.stats.pastVisitDepositConfirm,
    privateNoteMarkers: r.stats.privateNoteMarkers,
    legacyDepositPending: r.stats.legacyDepositPending,
    legacyDepositManual: r.stats.legacyDepositManual,
  };
}
