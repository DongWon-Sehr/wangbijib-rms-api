import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { asc, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../infra/db/client.js';
import { runMigrations } from '../infra/db/migrate.js';
import {
  activityLogs,
  adminUsers,
  branches,
  mailTemplates,
  reservationPayments,
  reservations,
  userBranchPermissions,
} from '../infra/db/schema/index.js';
import { formatKstDate } from '../modules/slots/policy.js';
import { KrwRateRequiredError, runLegacyMigration } from './migrate-legacy-lib.js';

const dir = new URL('./fixtures/legacy', import.meta.url).pathname;
const id = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;

let container: StartedPostgreSqlContainer;
let database: ReturnType<typeof createDb>;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  database = createDb(container.getConnectionUri());
  await runMigrations(database.db);
}, 120_000);

afterAll(async () => {
  await database?.close();
  await container?.stop();
});

const count = async (t: typeof reservations | typeof branches | typeof reservationPayments) =>
  (await database.db.select({ n: sql<number>`count(*)::int` }).from(t))[0]!.n;

describe('migrate-legacy (PostgreSQL 16, synthetic CSV)', () => {
  it('dry-run reports everything and writes nothing', async () => {
    const r = await runLegacyMigration(database.db, { dir, apply: false });
    expect(r.mode).toBe('dry-run');
    expect(await count(reservations)).toBe(0);
    expect(await count(branches)).toBe(0); // the seed ran inside the rolled-back transaction too

    expect(r.sheets.branch).toMatchObject({ rows: 4, existing: 3 });
    expect(r.sheets.branch!.rejected).toEqual([
      { row: 5, id: '00000000-0000-4000-8000-000000000999', reasons: ['branch id not in seed (seed-data.ts)'] },
    ]);
    expect(r.sheets.reservation).toMatchObject({ file: 'ok', rows: 9, inserted: 5, existing: 0 });
    expect(Object.fromEntries(r.sheets.reservation!.rejected.map((x) => [x.row, x.reasons]))).toEqual({
      6: ['unknown branch_id "00000000-0000-4000-8000-000000000999"'],
      7: ['pax out of range "0"'],
      8: ['unknown status "weird"'],
      10: ['duplicate id'],
    });
    expect(r.reservations.byBranch).toEqual({
      'myeongdong-central': { CONFIRMED: 3 },
      jongno: { CONFIRMED: 1 },
      'city-hall': { CANCELLED: 1 },
    });
    expect(r.reservations.byLegacyStatus).toEqual({ confirm: 3, pending: 1, cancel: 1 });
    expect(r.reservations.byLegacyDepositStatus).toEqual({ 'n/a': 2, pending: 1, confirm: 1, refund: 1 });
    expect(r.reservations.depositAmounts).toEqual({
      count: 3,
      min: 100,
      max: 150000,
      sum: 150220,
      values: { '100': 1, '120': 1, '150000': 1 },
    });
    expect(r.reservations.krwSuspects).toEqual([{ row: 5, id: id(4), amount: 150000 }]);
    expect(r.reservations).toMatchObject({ krwRateRequired: true, krwConverted: 0, paxNeedsInput: [] }); // no rate: nothing converted
    expect(r.reservations.phoneUnparsed).toBe(1);
    expect(r.reservations.corrected).toEqual([{ row: 9, id: id(8), from: '18:15', to: '18:00' }]);
    expect(r.reservations.paymentsInserted).toBe(2);
    expect(r.unprocessedResponses).toEqual([
      expect.objectContaining({ row: 3, reason: 'GROUP_RESERVATION' }),
      expect.objectContaining({ row: 4, reason: 'BRANCH_NOT_MATCHED', branchName: 'Wangbijib Gangnam Branch' }),
      expect.objectContaining({ row: 5, reason: 'NOT_PROCESSED' }),
      expect.objectContaining({ row: 6, reason: 'MISSING_IN_RESERVATION', responseId: 'r-9999' }),
    ]);
  }, 60_000);

  it('apply refuses KRW suspects without a rate and writes nothing', async () => {
    await expect(runLegacyMigration(database.db, { dir, apply: true })).rejects.toBeInstanceOf(KrwRateRequiredError);
    expect(await count(reservations)).toBe(0);
  }, 60_000);

  it('apply loads normalized rows', async () => {
    const r = await runLegacyMigration(database.db, { dir, apply: true, krwPerUsd: 1400 });
    expect(r.reservations).toMatchObject({ krwRateRequired: false, krwConverted: 1 });
    expect(r.reservations.krwSuspects).toEqual([{ row: 5, id: id(4), amount: 150000, usd: 107.14 }]);
    expect(r.reservations.depositAmounts).toMatchObject({ max: 120, sum: 327.14 });
    expect(r.sheets.user).toMatchObject({ inserted: 3, existing: 0 });
    expect(r.sheets.user!.rejected).toEqual([{ row: 5, id: '44444444-4444-4444-8444-444444444444', reasons: ['unknown role "owner"'] }]);
    expect(r.sheets.user_branch_permission).toMatchObject({ inserted: 2 });
    expect(r.sheets.user_branch_permission!.rejected).toEqual([{ row: 5, id: 'p4', reasons: ['unknown user_id'] }]);
    expect(r.sheets.mail_template).toMatchObject({ inserted: 2 });
    expect(r.sheets.activity_log).toMatchObject({ inserted: 2 });
    expect(r.sheets.activity_log!.rejected[0]!.reasons).toEqual(['unparseable timestamp "not a date"']);

    const rows = await database.db.select().from(reservations).orderBy(asc(reservations.id));
    expect(rows).toHaveLength(5);
    const [a, b, c, d] = rows as [typeof rows[number], typeof rows[number], typeof rows[number], typeof rows[number]];
    expect(a).toMatchObject({
      branchId: 'f70acea1-b633-485e-9c88-182686743861',
      reservedDate: '2025-03-01',
      slotTime: '18:30:00',
      guestName: 'Test Guest A',
      guestEmail: 'guest.a@example.com',
      guestPhone: '+821012345678',
      guestCountryCode: 'KR',
      notes: 'Window seat, please\n(birthday "cake")',
      internalNotes: 'staff note',
      privateNotes: '[이관] 레거시 예약',
      status: 'CONFIRMED',
      depositStatus: 'NA',
      depositAmount: '0.00',
      pendingExpiresAt: null,
    });
    expect(a.reservationCode).toMatch(/^WBJ-[2-9A-HJKMNP-Z]{6}$/);
    expect(a.reservedAt.toISOString()).toBe('2025-03-01T09:30:00.000Z'); // trigger: KST wall clock
    expect(a.createdAt.toISOString()).toBe('2025-02-20T01:00:00.000Z');
    expect(a.searchText).toContain(a.reservationCode);
    expect(b).toMatchObject({ slotTime: '18:30:00', guestPhone: '+14155550199', guestCountryCode: 'US', notes: null, status: 'CONFIRMED', depositStatus: 'NA', depositAmount: '100.00', privateNotes: '[이관] 레거시 예약\nprivate note' });
    expect(b.createdAt.toISOString()).toBe('2025-02-21T06:05:00.000Z');
    expect(c).toMatchObject({ reservedDate: '2025-03-02', slotTime: '12:00:00', status: 'CANCELLED', depositStatus: 'VOIDED', depositAmount: '120.00' });
    expect(d).toMatchObject({ guestPhone: '', guestCountryCode: 'UNKNOWN', depositStatus: 'VOIDED', depositAmount: '107.14' });
    // KRW memo appended on a new line to the existing staff memo
    expect(d.internalNotes).toBe(`no-show (memo only)\n[이관] 예약금 원화 ₩150,000 수령 (${formatKstDate(new Date())} 기준 환율 ₩1,400/USD → $107.14)`);
    expect(rows[4]).toMatchObject({ id: id(8), slotTime: '18:00:00' }); // off-boundary 18:15 -> top of the hour

    const payments = await database.db.select().from(reservationPayments).orderBy(asc(reservationPayments.reservationId));
    expect(payments.map((p) => [p.reservationId, p.provider, p.paymentKind, p.status, p.authorizedAmount, p.capturedAmount, p.penaltyRate])).toEqual([
      [id(3), 'legacy_squarespace', 'INITIAL', 'VOIDED', '120.00', null, 0],
      [id(4), 'legacy_squarespace', 'INITIAL', 'VOIDED', '107.14', null, 0],
    ]);

    const users = await database.db.select().from(adminUsers).orderBy(asc(adminUsers.email));
    expect(users.map((u) => [u.email, u.role, u.approvalStatus])).toEqual([
      ['admin.test@example.com', 'ADMIN', 'APPROVED'],
      ['manager@example.com', 'MANAGER', 'APPROVED'],
      ['viewer@example.com', 'VIEWER', 'DISABLED'],
    ]);
    expect(await database.db.select().from(userBranchPermissions)).toHaveLength(2);
    // Staff templates only: the automatic mail rows (system_code) are seeded by the migrate step.
    const tpls = await database.db.select().from(mailTemplates).where(isNull(mailTemplates.systemCode)).orderBy(asc(mailTemplates.name));
    expect(tpls.map((t) => [t.name, t.isActive, t.requiresAltBranch])).toEqual([
      ['Deposit Pending', true, false],
      ['Fully Booked - Alternative', false, true],
    ]);
    const logs = await database.db.select().from(activityLogs).orderBy(asc(activityLogs.createdAt));
    expect(logs.map((l) => [l.actorType, l.actorEmail, l.targetSummary, l.details, l.status])).toEqual([
      ['ADMIN', 'manager@example.com', 'Test Guest A (2)', 'status: pending → confirm', 'SUCCESS'],
      ['SYSTEM', null, null, 'mail send error', 'FAILURE'],
    ]);
  }, 60_000);

  it('re-running apply is a no-op that keeps reservation codes', async () => {
    const [before] = await database.db.select({ code: reservations.reservationCode }).from(reservations).where(eq(reservations.id, id(1)));
    const r = await runLegacyMigration(database.db, { dir, apply: true, krwPerUsd: 1400 });
    for (const s of ['user', 'user_branch_permission', 'mail_template', 'reservation', 'activity_log']) {
      expect(r.sheets[s]!.inserted, s).toBe(0);
    }
    expect(r.sheets.reservation!.existing).toBe(5);
    expect(r.reservations.paymentsInserted).toBe(0);
    expect(await count(reservationPayments)).toBe(2);
    const [after] = await database.db.select({ code: reservations.reservationCode }).from(reservations).where(eq(reservations.id, id(1)));
    expect(after!.code).toBe(before!.code);
    const [krwRow] = await database.db.select({ notes: reservations.internalNotes }).from(reservations).where(eq(reservations.id, id(4)));
    expect(krwRow!.notes!.match(/\[이관\]/g)).toHaveLength(1); // memo written on first insert only
  }, 60_000);
});
