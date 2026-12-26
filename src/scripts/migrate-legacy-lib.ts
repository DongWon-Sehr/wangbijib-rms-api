// One-time Google Sheets CSV -> PostgreSQL import (data-model.md 8). CLI: src/scripts/migrate-legacy.ts.
// Input: one CSV per legacy sheet (`<sheet>.csv`, File > Download > CSV of wangbijib-rms-admin's spreadsheet).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, gte, inArray, notExists, sql } from 'drizzle-orm';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { LEGACY_PRIVATE_NOTE_MARKER } from '../config/constants.js';
import type { Db } from '../infra/db/client.js';
import {
  activityLogs,
  adminUsers,
  branches,
  mailTemplates,
  reservationPayments,
  reservations,
  userBranchPermissions,
} from '../infra/db/schema/index.js';
import { seedDatabase } from '../modules/branches/seed.js';
import { enqueueReservationEventNotifications, type NotificationRuntimeConfig } from '../modules/notifications/service.js';
import { calcDepositUsd, depositRetryDeadline } from '../modules/payments/policy.js';
import { generateReservationCode } from '../modules/reservations/policy.js';
import { upcomingActive } from '../modules/reservations/repo.js';
import { formatKstDate } from '../modules/slots/policy.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Row = { row: number; v: Record<string, string>; cells: string[] };

export interface Rejected {
  row: number;
  id: string;
  reasons: string[];
}
export interface SheetReport {
  file: 'missing' | 'ok';
  rows: number;
  inserted: number;
  existing: number;
  rejected: Rejected[];
}
export type ReservationStats = MigrationReport['reservations'];
export interface MigrationReport {
  mode: 'dry-run' | 'apply';
  sheets: Record<string, SheetReport>;
  reservations: {
    byBranch: Record<string, Record<string, number>>;
    byLegacyStatus: Record<string, number>;
    byLegacyDepositStatus: Record<string, number>;
    depositAmounts: { count: number; min: number | null; max: number | null; sum: number; values: Record<string, number> };
    krwSuspects: { row: number; id: string; amount: number; usd?: number }[];
    /** Suspects exist but no krwPerUsd was given: amounts are left unconverted and apply is refused. */
    krwRateRequired: boolean;
    krwConverted: number;
    /** pax holds a phone-like value: not imported until paxOverrides gives the party size (console only). */
    paxNeedsInput: { row: number; id: string; value: string }[];
    phoneUnparsed: number;
    corrected: { row: number; id: string; from: string; to: string }[];
    paymentsInserted: number;
    /** Already-imported rows whose legacy deposit is still held (confirm, visit today+): VOIDED -> CAPTURED (8.2). */
    depositCorrections: { id: string; reservationCode: string; branch: string; visitDate: string; amount: number }[];
    /** Rows with deposit_status confirm whose visit date is before today (KST): left VOIDED, count only. */
    pastVisitDepositConfirm: number;
    /** Already-imported rows whose private_notes lacked LEGACY_PRIVATE_NOTE_MARKER: the marker line is prepended (8.2). */
    privateNoteMarkers: { id: string; reservationCode: string }[];
    /** deposit_status pending, 9+ guests, deadline (visit - 3 days 23:59 KST) not passed: DEPOSIT_PENDING + payment-link
     *  mail, new rows and already-imported NA rows alike (8.2). Only with notifications (console upload). */
    legacyDepositPending: { id: string; reservationCode: string; branch: string; visitDate: string; amount: number; existing: boolean }[];
    /** Same rows past the deadline, past the visit, or with no email: DEPOSIT_PENDING without a mail, so never
     *  auto-cancelled; staff contact the guest. */
    legacyDepositManual: { id: string; reservationCode: string; branch: string; visitDate: string; reason: LegacyManualReason }[];
  };
  unprocessedResponses: { row: number; reason: string; branchName: string; start: string; responseId: string }[] | 'missing';
}

export type LegacyManualReason = 'PAST_VISIT' | 'DEADLINE_PASSED' | 'NO_EMAIL';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, 'CONFIRMED' | 'CANCELLED'> = { confirm: 'CONFIRMED', pending: 'CONFIRMED', cancel: 'CANCELLED' };
// confirm = taken via Squarespace, not yet refunded; refund = refunded. A confirm with a visit today+ (KST) is still held
// (CAPTURED, refunded by staff via legacy-refunded); a past visit's confirm is treated as released (data-model.md 8.2).
// The pre-v1.13.0 rule (9-19 $100, then +$100 per 10 up to 79): legacy pending deposits keep it, whatever the console tiers say.
const LEGACY_DEPOSIT_TIERS = [
  { minPax: 9, maxPax: 19, amountUsd: 100 },
  { minPax: 20, maxPax: 29, amountUsd: 200 },
  { minPax: 30, maxPax: 39, amountUsd: 300 },
  { minPax: 40, maxPax: 49, amountUsd: 400 },
  { minPax: 50, maxPax: 59, amountUsd: 500 },
  { minPax: 60, maxPax: 69, amountUsd: 600 },
  { minPax: 70, maxPax: 79, amountUsd: 700 },
];
const DEPOSIT: Record<string, 'NA' | 'VOIDED'> = { '': 'NA', 'n/a': 'NA', pending: 'NA', confirm: 'VOIDED', refund: 'VOIDED' };
// First line of every legacy reservation's private_notes (비공개 메모), so staff can tell imported rows apart.
export { LEGACY_PRIVATE_NOTE_MARKER } from '../config/constants.js';
const withMarker = (notes: string | null) => (notes ? `${LEGACY_PRIVATE_NOTE_MARKER}\n${notes}` : LEGACY_PRIVATE_NOTE_MARKER);
const ROLES = new Set(['ADMIN', 'MANAGER', 'VIEWER']);
// Legacy deposits were sometimes taken in KRW: any deposit_amount >= this is treated as KRW (data-model.md 8.3).
const KRW_SUSPECT_MIN = 1000;

export class PaxInputRequiredError extends Error {
  constructor(readonly ids: string[]) {
    super(`${ids.length} rows have a phone number in pax: give their party size in paxOverrides`);
  }
}

// A pax cell holding a phone number (a column mix-up in the legacy sheet): phone characters only, >= 7 digits.
const isPhoneLike = (s: string) => /^\+?[\d\s().-]+$/.test(s) && s.replace(/\D/g, '').length >= 7;

export class KrwRateRequiredError extends Error {
  constructor(readonly count: number) {
    super(`${count} deposit_amount values >= ${KRW_SUSPECT_MIN} look like KRW: pass krwPerUsd (--krw-per-usd) to convert them`);
  }
}

// RFC 4180: quoted fields, "" escapes, CR/LF line breaks inside quotes, optional BOM.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field !== '' || row.length) row.push(field), rows.push(row);
  return rows;
}

export interface CsvSheet {
  header: string[];
  rows: Row[];
}

// Header names are trimmed; blank lines are dropped; `row` is the sheet row number (header is row 1).
export function sheetFromCsv(text: string): CsvSheet {
  const [header = [], ...body] = parseCsv(text);
  const rows = body
    .map((cells, i) => ({ row: i + 2, cells }))
    .filter(({ cells }) => cells.some((c) => c.trim() !== ''))
    .map(({ row, cells }) => ({ row, cells, v: Object.fromEntries(header.map((h, j) => [h.trim(), cells[j] ?? ''])) }));
  return { header: header.map((h) => h.trim()), rows };
}

async function readSheet(dir: string, name: string): Promise<CsvSheet | null> {
  const text = await readFile(join(dir, `${name}.csv`), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  return text === null ? null : sheetFromCsv(text);
}

// GAS safeCell prefixed text with ' to stop formula parsing (data-model.md 8.3).
export const clean = (s: string | undefined) => (s ?? '').replace(/^'/, '').trim();
const orNull = (s: string) => (s === '' ? null : s);
const bool = (s: string | undefined) => /^(true|1|yes)$/i.test((s ?? '').trim());

// Sheets CSV holds the display string; parse it as-is (never as a serial number — 1899 LMT drift, 8.3).
// Accepts `2025-03-01 18:30[:00]`, `2025. 3. 1 오후 6:30:00` (ko locale), `3/1/2025 18:30:00` / `... 6:30:00 PM`.
export function parseLegacyDateTime(raw: string): { date: string; time: string | null } | null {
  const s = clean(raw);
  let m: RegExpMatchArray | null;
  let y: number, mo: number, d: number, h = 0, mi = 0, sec = 0, ampm: string | undefined;
  let hasTime: boolean;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
    hasTime = m[4] !== undefined;
    if (hasTime) [h, mi, sec] = [+m[4]!, +m[5]!, +(m[6] ?? 0)];
  } else if ((m = s.match(/^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?(?:\s+(오전|오후)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
    hasTime = m[5] !== undefined;
    if (hasTime) [h, mi, sec, ampm] = [+m[5]!, +m[6]!, +(m[7] ?? 0), m[4] === '오후' ? 'PM' : m[4] && 'AM'];
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i))) {
    [mo, d, y] = [+m[1]!, +m[2]!, +m[3]!];
    hasTime = m[4] !== undefined;
    if (hasTime) [h, mi, sec, ampm] = [+m[4]!, +m[5]!, +(m[6] ?? 0), m[7]?.toUpperCase()];
  } else return null;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (ampm === 'PM' ? 12 : 0);
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return { date: `${y}-${p(mo)}-${p(d)}`, time: hasTime ? `${p(h)}:${p(mi)}:${p(sec)}` : null };
}

// Legacy sheet wall-clock values are KST (GAS project timeZone Asia/Seoul).
export function kstTimestamp(raw: string): Date | null {
  const p = parseLegacyDateTime(raw);
  return p ? new Date(`${p.date}T${p.time ?? '00:00:00'}+09:00`) : null;
}

// E.164 via libphonenumber-js (also tried with a leading +); unparseable -> digits only, country UNKNOWN (8.1).
export function normalizePhone(raw: string): { phone: string; country: string; parsed: boolean } {
  const s = clean(raw);
  const digits = s.replace(/\D/g, '');
  for (const candidate of [s, `+${digits}`]) {
    const p = digits ? parsePhoneNumberFromString(candidate) : undefined;
    if (p?.isValid()) return { phone: p.number, country: p.country ?? 'UNKNOWN', parsed: true };
  }
  return { phone: digits, country: 'UNKNOWN', parsed: false };
}

// Slots are 10-minute: an off-boundary legacy time goes to the top of its hour (18:08/18:15 -> 18:00) and seconds
// are dropped; on-boundary times keep their minutes (data-model.md 8.4). Input/output `HH:mm:ss`.
export function toSlotTime(t: string): string {
  return +t.slice(3, 5) % 10 === 0 ? `${t.slice(0, 5)}:00` : `${t.slice(0, 2)}:00:00`;
}

export function parseAmount(raw: string): number | null {
  const s = clean(raw).replace(/[$₩,\s]|USD|KRW/gi, '');
  if (s === '') return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

const emptySheet = (file: SheetReport['file'], rows = 0): SheetReport => ({ file, rows, inserted: 0, existing: 0, rejected: [] });

async function insertNew<T extends { id: string }>(
  rows: T[],
  insert: (chunk: T[]) => Promise<{ id: string }[]>,
): Promise<Set<string>> {
  const inserted = new Set<string>();
  for (let i = 0; i < rows.length; i += 500) for (const r of await insert(rows.slice(i, i + 500))) inserted.add(r.id);
  return inserted;
}

class DryRunRollback extends Error {}

// Runs fn in one transaction; commit=false rolls it back after fn finishes (dry-run/preview: same inserts, nothing kept).
export async function inTransaction<T>(db: Db, commit: boolean, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let result: T | undefined;
  try {
    await db.transaction(async (tx) => {
      result = await fn(tx);
      if (!commit) throw new DryRunRollback();
    });
  } catch (e) {
    if (!(e instanceof DryRunRollback)) throw e;
  }
  return result!;
}

export function runLegacyMigration(db: Db, opts: { dir: string; apply: boolean; krwPerUsd?: number | undefined }): Promise<MigrationReport> {
  return inTransaction(db, opts.apply, (tx) => importAll(tx, opts.dir, opts.apply ? 'apply' : 'dry-run', opts.krwPerUsd));
}

async function importAll(tx: Tx, dir: string, mode: MigrationReport['mode'], krwPerUsd?: number): Promise<MigrationReport> {
  // Seed keeps the legacy branch ids, so branch_id maps 1:1 (data-model.md 6). Inserts missing rows only.
  await seedDatabase(tx as unknown as Db, null);
  const branchRows = await tx.select({ id: branches.id, slug: branches.slug, nameEn: branches.nameI18n }).from(branches);
  const slugById = new Map(branchRows.map((b) => [b.id, b.slug]));
  const sheets: Record<string, SheetReport> = {};

  // 1. branch: verify mapping only (values come from the seed)
  const branchCsv = await readSheet(dir, 'branch');
  const branchNamesEn = new Set(branchRows.map((b) => b.nameEn.en));
  sheets.branch = emptySheet(branchCsv ? 'ok' : 'missing', branchCsv?.rows.length);
  for (const { row, v } of branchCsv?.rows ?? []) {
    const id = clean(v.id).toLowerCase();
    if (v.branch_name_en) branchNamesEn.add(clean(v.branch_name_en));
    if (slugById.has(id)) sheets.branch.existing++;
    else sheets.branch.rejected.push({ row, id, reasons: ['branch id not in seed (seed-data.ts)'] });
  }

  // 5. user -> admin_users
  const userCsv = await readSheet(dir, 'user');
  sheets.user = emptySheet(userCsv ? 'ok' : 'missing', userCsv?.rows.length);
  const users: (typeof adminUsers.$inferInsert & { id: string })[] = [];
  for (const { row, v } of userCsv?.rows ?? []) {
    const id = clean(v.id).toLowerCase();
    const role = clean(v.role).toUpperCase();
    const reasons = [
      !UUID_RE.test(id) && 'invalid id',
      !ROLES.has(role) && `unknown role "${clean(v.role)}"`,
      !clean(v.user_email) && 'missing user_email',
    ].filter((r): r is string => !!r);
    if (reasons.length) {
      sheets.user.rejected.push({ row, id, reasons });
      continue;
    }
    users.push({
      id,
      email: clean(v.user_email).toLowerCase(),
      name: clean(v.user_name) || clean(v.user_email),
      role: role as 'ADMIN',
      approvalStatus: bool(v.enabled) ? 'APPROVED' : 'DISABLED',
      createdAt: kstTimestamp(v.created_at ?? '') ?? new Date(),
    });
  }
  // conflict on id or email (e.g. already signed up via OAuth): keep the existing row
  const newUsers = await insertNew(users, (c) =>
    tx.insert(adminUsers).values(c).onConflictDoNothing().returning({ id: adminUsers.id }),
  );
  sheets.user.inserted = newUsers.size;
  sheets.user.existing = users.length - newUsers.size;

  // 6. user_branch_permission (enabled rows only; orphans skipped)
  const permCsv = await readSheet(dir, 'user_branch_permission');
  sheets.user_branch_permission = emptySheet(permCsv ? 'ok' : 'missing', permCsv?.rows.length);
  const userIdsInDb = new Set(
    users.length
      ? (await tx.select({ id: adminUsers.id }).from(adminUsers).where(inArray(adminUsers.id, users.map((u) => u.id)))).map((u) => u.id)
      : [],
  );
  const perms: { userId: string; branchId: string }[] = [];
  for (const { row, v } of permCsv?.rows ?? []) {
    if (!bool(v.enabled)) continue;
    const userId = clean(v.user_id).toLowerCase();
    const branchId = clean(v.branch_id).toLowerCase();
    const reasons = [!userIdsInDb.has(userId) && 'unknown user_id', !slugById.has(branchId) && 'unknown branch_id'].filter(
      (r): r is string => !!r,
    );
    if (reasons.length) sheets.user_branch_permission.rejected.push({ row, id: clean(v.id), reasons });
    else perms.push({ userId, branchId });
  }
  let permInserted = 0;
  for (let i = 0; i < perms.length; i += 500) {
    permInserted += (
      await tx.insert(userBranchPermissions).values(perms.slice(i, i + 500)).onConflictDoNothing().returning({ u: userBranchPermissions.userId })
    ).length;
  }
  sheets.user_branch_permission.inserted = permInserted;
  sheets.user_branch_permission.existing = perms.length - permInserted;

  // 7. mail_template -> mail_templates (all manual templates)
  const tplCsv = await readSheet(dir, 'mail_template');
  sheets.mail_template = emptySheet(tplCsv ? 'ok' : 'missing', tplCsv?.rows.length);
  const tpls: (typeof mailTemplates.$inferInsert & { id: string })[] = [];
  for (const { row, v } of tplCsv?.rows ?? []) {
    const id = clean(v.id).toLowerCase();
    const reasons = [!UUID_RE.test(id) && 'invalid id', !clean(v.template_name) && 'missing template_name'].filter(
      (r): r is string => !!r,
    );
    if (reasons.length) {
      sheets.mail_template.rejected.push({ row, id, reasons });
      continue;
    }
    const bodyHtml = v.body_html ?? '';
    tpls.push({
      id,
      name: clean(v.template_name),
      subject: '',
      bodyHtml,
      requiresAltBranch: bodyHtml.includes('[[alt_'),
      isActive: bool(v.enabled),
    });
  }
  const newTpls = await insertNew(tpls, (c) =>
    tx.insert(mailTemplates).values(c).onConflictDoNothing({ target: mailTemplates.id }).returning({ id: mailTemplates.id }),
  );
  sheets.mail_template.inserted = newTpls.size;
  sheets.mail_template.existing = tpls.length - newTpls.size;

  // 8. reservation -> reservations (+ reservation_payments)
  const res = await importReservations(tx, await readSheet(dir, 'reservation'), slugById, {
    krwPerUsd,
    apply: mode === 'apply',
    rejectPhonePax: true,
  });
  sheets.reservation = res.sheet;
  const { stats, responseIds } = res;

  // 10. activity_log -> activity_logs (original action/target_type names kept)
  const logCsv = await readSheet(dir, 'activity_log');
  sheets.activity_log = emptySheet(logCsv ? 'ok' : 'missing', logCsv?.rows.length);
  const logs: (typeof activityLogs.$inferInsert & { id: string })[] = [];
  for (const { row, v } of logCsv?.rows ?? []) {
    const id = clean(v.id).toLowerCase();
    const createdAt = kstTimestamp(v.timestamp ?? '');
    const st = clean(v.status).toUpperCase();
    const status = st === '완료' || st === 'SUCCESS' || st === '' ? 'SUCCESS' : st === '실패' || st === 'FAILURE' ? 'FAILURE' : null;
    const reasons = [
      !UUID_RE.test(id) && 'invalid id',
      !createdAt && `unparseable timestamp "${clean(v.timestamp)}"`,
      !clean(v.action) && 'missing action',
      !status && `unknown status "${clean(v.status)}"`,
    ].filter((r): r is string => !!r);
    if (reasons.length) {
      sheets.activity_log.rejected.push({ row, id, reasons });
      continue;
    }
    const email = clean(v.actor_email);
    logs.push({
      id,
      createdAt: createdAt!,
      actorType: email ? 'ADMIN' : 'SYSTEM',
      actorEmail: orNull(email.toLowerCase()),
      actorName: orNull(clean(v.actor_name)),
      ip: orNull(clean(v.ip)),
      action: clean(v.action),
      targetType: clean(v.target_type),
      targetId: orNull(clean(v.target_id)),
      targetSummary: orNull(clean(v.target)),
      changesJson: {},
      details: orNull(clean(v.details)),
      status: status!,
    });
  }
  const newLogs = await insertNew(logs, (c) =>
    tx.insert(activityLogs).values(c).onConflictDoNothing({ target: activityLogs.id }).returning({ id: activityLogs.id }),
  );
  sheets.activity_log.inserted = newLogs.size;
  sheets.activity_log.existing = logs.length - newLogs.size;

  // Responses (Elfsight raw sheet, positional columns as in ReservationBatch.js): report rows never loaded. Output only.
  const responses = await readSheet(dir, 'Responses');
  const unprocessed: Exclude<MigrationReport['unprocessedResponses'], 'missing'> = [];
  for (const { row, cells } of responses?.rows ?? []) {
    const branchName = clean(cells[0]);
    const responseId = clean(cells[11]);
    if (!branchName) continue;
    const reason =
      branchName === 'Group Reservation'
        ? 'GROUP_RESERVATION'
        : !branchNamesEn.has(branchName)
          ? 'BRANCH_NOT_MATCHED'
          : !responseId
            ? 'NOT_PROCESSED'
            : !responseIds.has(responseId)
              ? 'MISSING_IN_RESERVATION'
              : null;
    if (reason) unprocessed.push({ row, reason, branchName, start: clean(cells[1]), responseId });
  }

  return { mode, sheets, reservations: stats, unprocessedResponses: responses ? unprocessed : 'missing' };
}

// 8. reservation sheet -> reservations (+ legacy VOIDED reservation_payments). Shared by the CLI and the
// admin console upload (POST /api/v1/admin/migration/reservations). No events or telegram; the only guest mail is the
// DEPOSIT_REQUESTED payment link (console upload only, markLegacyDepositsPending).
// KRW suspects are converted with krwPerUsd (memo appended); without it, apply throws KrwRateRequiredError.
// A phone number in pax waits for paxOverrides[id] (console); without it the row is listed in paxNeedsInput and apply throws.
export async function importReservations(
  tx: Tx,
  resCsv: CsvSheet | null,
  slugById: Map<string, string>,
  opts: {
    krwPerUsd?: number | undefined;
    apply: boolean;
    paxOverrides?: Record<string, number> | undefined;
    rejectPhonePax?: boolean;
    /** Console upload: legacy deposits never paid become DEPOSIT_PENDING with a payment-link mail. CLI: left NA. */
    notifications?: NotificationRuntimeConfig | undefined;
  },
): Promise<{ sheet: SheetReport; stats: ReservationStats; responseIds: Set<string> }> {
  const sheet = emptySheet(resCsv ? 'ok' : 'missing', resCsv?.rows.length);
  const stats: ReservationStats = {
    byBranch: {},
    byLegacyStatus: {},
    byLegacyDepositStatus: {},
    depositAmounts: { count: 0, min: null, max: null, sum: 0, values: {} },
    krwSuspects: [],
    krwRateRequired: false,
    paxNeedsInput: [],
    krwConverted: 0,
    phoneUnparsed: 0,
    corrected: [],
    paymentsInserted: 0,
    depositCorrections: [],
    pastVisitDepositConfirm: 0,
    privateNoteMarkers: [],
    legacyDepositPending: [],
    legacyDepositManual: [],
  };
  const inc = (o: Record<string, number>, k: string) => (o[k] = (o[k] ?? 0) + 1);
  const resRows: (typeof reservations.$inferInsert & { id: string })[] = [];
  const paidAmount = new Map<string, { amount: number; status: 'VOIDED' | 'CAPTURED'; at: Date }>();
  const confirmIds: string[] = []; // deposit_status confirm: correction candidates when already imported
  const pendingIds = new Set<string>(); // deposit_status pending of a confirmed reservation: DEPOSIT_PENDING candidates
  const seen = new Set<string>();
  const responseIds = new Set<string>();
  const runDate = formatKstDate(new Date()); // the rate is the one on the execution date (KST); also "today" for deposits
  // One upcoming active reservation per guest (email or phone): rows that would add a second one are rejected.
  // The DB's existing upcoming reservations win, then the first such row in the sheet.
  const now = new Date();
  const takenEmail = new Map<string, string>(); // contact -> reservation id holding it
  const takenPhone = new Map<string, string>();
  for (const r of await tx
    .select({ id: reservations.id, email: reservations.guestEmail, phone: reservations.guestPhone })
    .from(reservations)
    .where(upcomingActive(now))) {
    if (r.email) takenEmail.set(r.email.toLowerCase(), r.id);
    if (r.phone) takenPhone.set(r.phone, r.id);
  }
  for (const { row, v } of resCsv?.rows ?? []) {
    const id = clean(v.id).toLowerCase();
    const branchId = clean(v.branch_id).toLowerCase();
    const when = parseLegacyDateTime(v.reservation_date ?? '');
    const paxRaw = clean(v.pax);
    let pax = Number(paxRaw);
    const paxOk = Number.isInteger(pax) && pax >= 1 && pax <= 100;
    const paxPhone = !paxOk && !opts.rejectPhonePax && isPhoneLike(paxRaw); // CLI: no overrides, stays rejected
    const legacyStatus = clean(v.status).toLowerCase();
    const legacyDeposit = clean(v.deposit_status).toLowerCase();
    let amount = parseAmount(v.deposit_amount ?? '');
    const createdAt = kstTimestamp(v.booking_request_date ?? '') ?? kstTimestamp(v.created_at ?? '');
    if (clean(v.response_id)) responseIds.add(clean(v.response_id));
    const reasons = [
      !UUID_RE.test(id) && 'invalid id',
      seen.has(id) && 'duplicate id',
      !slugById.has(branchId) && `unknown branch_id "${branchId}"`,
      !when && `unparseable reservation_date "${clean(v.reservation_date)}"`,
      when && !when.time && 'reservation_date has no time',
      !paxOk && !paxPhone && `pax out of range "${paxRaw}"`,
      !(legacyStatus in STATUS) && `unknown status "${legacyStatus}"`,
      !(legacyDeposit in DEPOSIT) && `unknown deposit_status "${legacyDeposit}"`,
      amount === null && `invalid deposit_amount "${clean(v.deposit_amount)}"`,
      !createdAt && 'unparseable booking_request_date and created_at',
      !clean(v.customer_name) && 'missing customer_name',
    ].filter((r): r is string => !!r);
    seen.add(id);
    if (reasons.length) {
      sheet.rejected.push({ row, id, reasons });
      continue;
    }
    const paxOverride = paxPhone ? opts.paxOverrides?.[id] : undefined;
    if (paxPhone && paxOverride === undefined) {
      stats.paxNeedsInput.push({ row, id, value: paxRaw });
      continue;
    }
    const status = STATUS[legacyStatus]!;
    const held = legacyDeposit === 'confirm' && when!.date >= runDate;
    if (legacyDeposit === 'confirm' && !held) stats.pastVisitDepositConfirm++;
    if (legacyDeposit === 'confirm') confirmIds.push(id);
    const depositStatus = held ? 'CAPTURED' : DEPOSIT[legacyDeposit]!;
    if (legacyDeposit === 'pending' && status === 'CONFIRMED' && opts.notifications) pendingIds.add(id);
    const slotTime = toSlotTime(when!.time!);
    if (slotTime !== when!.time) stats.corrected.push({ row, id, from: when!.time!.slice(0, 5), to: slotTime.slice(0, 5) });
    const hasPhone = clean(v.phone_number) !== '';
    const phone = normalizePhone(paxPhone && !hasPhone ? paxRaw : (v.phone_number ?? ''));
    const email = clean(v.email).toLowerCase();
    if (status === 'CONFIRMED' && new Date(`${when!.date}T${slotTime}+09:00`) > now) {
      const holder = (email && takenEmail.get(email)) || (phone.phone && takenPhone.get(phone.phone));
      if (holder && holder !== id) {
        sheet.rejected.push({ row, id, reasons: ['guest already has an upcoming reservation (same email or phone)'] });
        continue;
      }
      if (email) takenEmail.set(email, id);
      if (phone.phone) takenPhone.set(phone.phone, id);
    }
    if (!phone.parsed) stats.phoneUnparsed++;
    inc((stats.byBranch[slugById.get(branchId)!] ??= {}), status);
    inc(stats.byLegacyStatus, legacyStatus);
    inc(stats.byLegacyDepositStatus, legacyDeposit || '(blank)');
    let internalNotes = clean(v.internal_notes);
    const addNote = (line: string) => (internalNotes = internalNotes ? `${internalNotes}\n${line}` : line);
    if (paxPhone) {
      pax = paxOverride!;
      addNote(
        hasPhone
          ? `[이관] 원본 인원 칸에 전화번호 형식 값(${paxRaw})이 있어 메모로 보존(기존 전화번호 유지), 인원 ${pax}명은 이관 시 입력`
          : `[이관] 원본 인원 칸의 전화번호 형식 값(${paxRaw})을 전화번호로 옮김, 인원 ${pax}명은 이관 시 입력`,
      );
    }
    if (amount! >= KRW_SUSPECT_MIN) {
      const { krwPerUsd } = opts;
      if (krwPerUsd) {
        const krw = amount!;
        amount = Math.round((krw / krwPerUsd) * 100) / 100;
        stats.krwSuspects.push({ row, id, amount: krw, usd: amount });
        stats.krwConverted++;
        const won = (n: number) => `₩${n.toLocaleString('en-US')}`;
        const memo = `[이관] 예약금 원화 ${won(krw)} 수령 (${runDate} 기준 환율 ${won(krwPerUsd)}/USD → $${amount.toFixed(2)})`;
        addNote(memo);
      } else {
        stats.krwSuspects.push({ row, id, amount: amount! });
        stats.krwRateRequired = true;
      }
    }
    if (amount! > 0) {
      const d = stats.depositAmounts;
      d.count++;
      d.sum = Math.round((d.sum + amount!) * 100) / 100;
      d.min = d.min === null ? amount! : Math.min(d.min, amount!);
      d.max = d.max === null ? amount! : Math.max(d.max, amount!);
      inc(d.values, String(amount));
    }
    if (depositStatus !== 'NA') paidAmount.set(id, { amount: amount!, status: depositStatus, at: createdAt! });
    resRows.push({
      id,
      reservationCode: generateReservationCode(),
      branchId,
      reservedDate: when!.date,
      slotTime,
      reservedAt: new Date(`${when!.date}T${slotTime}+09:00`), // the DB trigger recomputes it anyway
      pax,
      guestName: clean(v.customer_name),
      guestEmail: email,
      guestPhone: phone.phone,
      guestCountryCode: phone.country,
      notes: orNull(clean(v.notes)),
      internalNotes: orNull(internalNotes),
      privateNotes: withMarker(orNull(clean(v.private_notes))),
      status,
      depositStatus,
      depositAmount: String(amount),
      createdAt: createdAt!,
      updatedAt: kstTimestamp(v.updated_at ?? '') ?? createdAt!,
    });
  }
  if (opts.apply && stats.krwRateRequired) throw new KrwRateRequiredError(stats.krwSuspects.length);
  if (opts.apply && stats.paxNeedsInput.length) throw new PaxInputRequiredError(stats.paxNeedsInput.map((x) => x.id));
  // ON CONFLICT DO NOTHING also swallows a reservation_code collision: retry those rows with fresh codes.
  const newRes = new Set<string>();
  let pending = resRows;
  for (let attempt = 0; pending.length && attempt < 5; attempt++) {
    for (const id of await insertNew(pending, (c) =>
      tx.insert(reservations).values(c).onConflictDoNothing().returning({ id: reservations.id }),
    ))
      newRes.add(id);
    const notInserted = pending.filter((r) => !newRes.has(r.id)).map((r) => r.id);
    const existing = new Set<string>();
    for (let i = 0; i < notInserted.length; i += 500) {
      const chunk = notInserted.slice(i, i + 500);
      for (const r of await tx.select({ id: reservations.id }).from(reservations).where(inArray(reservations.id, chunk))) existing.add(r.id);
    }
    pending = pending
      .filter((r) => !newRes.has(r.id) && !existing.has(r.id))
      .map((r) => ({ ...r, reservationCode: generateReservationCode() }));
  }
  if (pending.length) throw new Error(`reservation_code collisions persisted for ${pending.length} rows`);
  sheet.inserted = newRes.size;
  sheet.existing = resRows.length - newRes.size;
  // Payments only for reservations inserted now, so a re-run never duplicates them (8.2).
  const payments = [...paidAmount].filter(([id]) => newRes.has(id));
  for (let i = 0; i < payments.length; i += 500) {
    await tx.insert(reservationPayments).values(
      payments.slice(i, i + 500).map(([reservationId, p]) => ({
        reservationId,
        provider: 'legacy_squarespace' as const,
        paymentKind: 'INITIAL' as const,
        status: p.status,
        authorizedAmount: String(p.amount),
        ...(p.status === 'CAPTURED' ? { capturedAmount: String(p.amount), capturedAt: p.at } : {}),
        penaltyRate: 0,
      })),
    );
  }
  stats.paymentsInserted = payments.length;

  // Rows imported before this rule set VOIDED for every confirm: a deposit still held (visit today+) becomes CAPTURED.
  // Only the deposit columns change; staff edits since the first import (name, pax, notes, status) stay.
  const correctIds = confirmIds.filter((id) => !newRes.has(id));
  for (let i = 0; i < correctIds.length; i += 500) {
    const due = await tx
      .select({ reservation: reservations, payment: reservationPayments })
      .from(reservations)
      .innerJoin(
        reservationPayments,
        and(
          eq(reservationPayments.reservationId, reservations.id),
          eq(reservationPayments.provider, 'legacy_squarespace'),
          eq(reservationPayments.status, 'VOIDED'),
        ),
      )
      .where(
        and(
          inArray(reservations.id, correctIds.slice(i, i + 500)),
          eq(reservations.depositStatus, 'VOIDED'),
          gte(reservations.reservedDate, runDate),
        ),
      );
    for (const { reservation: r, payment: p } of due) {
      await tx
        .update(reservationPayments)
        .set({ status: 'CAPTURED', capturedAmount: p.authorizedAmount, capturedAt: r.createdAt, updatedAt: now })
        .where(and(eq(reservationPayments.id, p.id), eq(reservationPayments.status, 'VOIDED')));
      await tx
        .update(reservations)
        .set({ depositStatus: 'CAPTURED', updatedAt: now })
        .where(and(eq(reservations.id, r.id), eq(reservations.depositStatus, 'VOIDED')));
      stats.depositCorrections.push({
        id: r.id,
        reservationCode: r.reservationCode,
        branch: slugById.get(r.branchId) ?? r.branchId,
        visitDate: r.reservedDate,
        amount: Number(p.authorizedAmount),
      });
    }
  }
  stats.depositCorrections.sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.id.localeCompare(b.id));

  // Rows imported before the marker rule: prepend the marker line, keeping the current note (console edits included).
  // Only private_notes (+ updated_at, as above) changes; a line already equal to the marker means it is done.
  const existingIds = resRows.map((r) => r.id).filter((id) => !newRes.has(id));
  for (let i = 0; i < existingIds.length; i += 500) {
    const rows = await tx
      .select({ id: reservations.id, reservationCode: reservations.reservationCode, privateNotes: reservations.privateNotes })
      .from(reservations)
      .where(inArray(reservations.id, existingIds.slice(i, i + 500)));
    for (const r of rows) {
      if (r.privateNotes?.split('\n').includes(LEGACY_PRIVATE_NOTE_MARKER)) continue;
      await tx.update(reservations).set({ privateNotes: withMarker(r.privateNotes), updatedAt: now }).where(eq(reservations.id, r.id));
      stats.privateNoteMarkers.push({ id: r.id, reservationCode: r.reservationCode });
    }
  }
  stats.privateNoteMarkers.sort((a, b) => a.id.localeCompare(b.id));

  if (opts.notifications && pendingIds.size) await markLegacyDepositsPending(tx, [...pendingIds], newRes, slugById, stats, opts.notifications, now);

  return { sheet, stats, responseIds };
}

// 8.2 deposit_status pending: the guest never paid the Squarespace deposit. A party that needs a deposit under the new
// rules (9+) becomes DEPOSIT_PENDING. Before the deadline (and with an email) it gets one payment-link mail, is paid on
// the manage page like a refused saved-card hold (AUTH_FAILED, policy 3.6) and is auto-cancelled if unpaid by
// depositRetryDeadline. Otherwise (deadline or visit passed, no email) no mail: the auto-cancel only takes rows whose
// mail was queued, so staff handle these by phone. Uses the DB row (staff edits to pax/date count) and only a legacy row
// still NA with no payment at all, so a re-run (re-upload of the current sheet) never converts or mails twice.
async function markLegacyDepositsPending(
  tx: Tx,
  ids: string[],
  newRes: Set<string>,
  slugById: Map<string, string>,
  stats: ReservationStats,
  notifications: NotificationRuntimeConfig,
  now: Date,
): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await tx
      .select({ reservation: reservations, branch: branches })
      .from(reservations)
      .innerJoin(branches, eq(branches.id, reservations.branchId))
      .where(
        and(
          inArray(reservations.id, ids.slice(i, i + 500)),
          eq(reservations.status, 'CONFIRMED'),
          eq(reservations.depositStatus, 'NA'),
          sql`position(${LEGACY_PRIVATE_NOTE_MARKER} in coalesce(${reservations.privateNotes}, '')) > 0`,
          notExists(tx.select({ id: reservationPayments.id }).from(reservationPayments).where(eq(reservationPayments.reservationId, reservations.id))),
        ),
      );
    for (const { reservation: r, branch } of rows) {
      // Legacy bookings were made under the old 9+ rule, not the console-edited tiers.
      const amount = calcDepositUsd(r.pax, LEGACY_DEPOSIT_TIERS);
      if (amount === 0) continue; // 8 or fewer: no deposit needed, NA as before
      const base = { id: r.id, reservationCode: r.reservationCode, branch: slugById.get(r.branchId) ?? r.branchId, visitDate: r.reservedDate };
      const manual: LegacyManualReason | null =
        r.reservedAt <= now ? 'PAST_VISIT' : depositRetryDeadline(r.reservedDate) <= now ? 'DEADLINE_PASSED' : !r.guestEmail ? 'NO_EMAIL' : null;
      const [updated] = await tx
        .update(reservations)
        .set({ depositStatus: 'DEPOSIT_PENDING', depositAmount: amount.toFixed(2), depositDueAt: depositRetryDeadline(r.reservedDate), updatedAt: now })
        .where(and(eq(reservations.id, r.id), eq(reservations.depositStatus, 'NA')))
        .returning();
      if (!updated) continue;
      if (manual) {
        stats.legacyDepositManual.push({ ...base, reason: manual });
        continue;
      }
      await enqueueReservationEventNotifications(tx, notifications, {
        reservation: updated,
        branch,
        emailTemplate: 'DEPOSIT_REQUESTED',
        emailRequestKey: `legacy-deposit-pending:${r.id}`,
      });
      stats.legacyDepositPending.push({ ...base, amount, existing: !newRes.has(r.id) });
    }
  }
  stats.legacyDepositPending.sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.id.localeCompare(b.id));
  stats.legacyDepositManual.sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.id.localeCompare(b.id));
}
