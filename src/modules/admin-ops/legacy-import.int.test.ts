import { readFileSync } from 'node:fs';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activityLogs, outboxJobs, reservationPayments, reservations } from '../../infra/db/schema/index.js';
import { loggerOptions } from '../../infra/logger/pino.js';
import { LEGACY_PRIVATE_NOTE_MARKER, normalizePhone } from '../../scripts/migrate-legacy-lib.js';
import { formatKstDate } from '../slots/policy.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

const FIXTURE = readFileSync(new URL('../../scripts/fixtures/legacy/reservation.csv', import.meta.url), 'utf8');
const URL_ = '/api/v1/admin/migration/reservations';
const MARKER = 'ZZCSVMARKERZZ'; // must never show up in responses' error paths or logs
const BRANCH = 'f70acea1-b633-485e-9c88-182686743861';
const legacyId = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;

let h: Harness;
let superCookie: string;
let adminCookie: string;
const logLines: string[] = [];

beforeAll(async () => {
  h = await startHarness({
    env: { BOOTSTRAP_ADMIN_EMAIL: ' Owner@Wangbijib.test ' },
    logger: { ...loggerOptions({ LOG_LEVEL: 'trace' }), stream: { write: (l: string) => void logLines.push(l) } },
  });
  superCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN', [], 'owner@wangbijib.test', true));
  adminCookie = await sessionCookie(h, await createAdmin(h, 'ADMIN'));
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const upload = (cookie: string, mode: 'preview' | 'apply', csv: string, krwPerUsd?: number, paxOverrides?: Record<string, number>) =>
  h.app.inject({ method: 'POST', url: URL_, headers: { cookie, origin: CONSOLE_ORIGIN }, payload: { mode, csv, krwPerUsd, paxOverrides } });
const memo = (krw: string, rate: string, usd: string) =>
  `[이관] 예약금 원화 ₩${krw} 수령 (${formatKstDate(new Date())} 기준 환율 ₩${rate}/USD → $${usd})`;
const count = async () => (await h.db.select({ n: sql<number>`count(*)::int` }).from(reservations))[0]!.n;

describe('POST /api/v1/admin/migration/reservations', () => {
  it('exposes isSuperAdmin on /auth/me', async () => {
    const me = (cookie: string) => h.app.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie } });
    expect((await me(superCookie)).json().data.isSuperAdmin).toBe(true);
    expect((await me(adminCookie)).json().data.isSuperAdmin).toBe(false);
  });

  it('rejects a non-super-admin ADMIN with 403', async () => {
    const res = await upload(adminCookie, 'preview', FIXTURE);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN_SUPER_ADMIN_ONLY');
  });

  it('rejects the whole file when required columns are missing', async () => {
    const res = await upload(superCookie, 'apply', `id,branch_id,customer_name,status\n${legacyId(9)},${BRANCH},${MARKER},confirm\n`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'LEGACY_CSV_MISSING_COLUMNS',
      details: { missingColumns: ['reservation_date', 'pax', 'booking_request_date|created_at'] },
    });
    expect(res.body).not.toContain(MARKER);
    expect((await upload(superCookie, 'apply', '  \n')).json().error.code).toBe('LEGACY_CSV_EMPTY');
    expect((await upload(superCookie, 'apply', FIXTURE.split('\n')[0]!)).json().error.code).toBe('LEGACY_CSV_EMPTY');
  });

  it('preview reports without writing; apply inserts with legacy VOIDED payments; re-apply is a no-op', async () => {
    // No rate: preview lists the KRW suspects unconverted and flags it; apply is refused.
    const preview = await upload(superCookie, 'preview', FIXTURE);
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data).toMatchObject({
      mode: 'preview',
      rows: 9,
      inserted: 5,
      existing: 0,
      paymentsInserted: 2,
      krwRateRequired: true,
      krwConverted: 0,
      krwSuspects: [{ row: 5, id: legacyId(4), amount: 150000 }],
      depositAmounts: { max: 150000 },
      paxNeedsInput: [],
    });
    expect(preview.json().data.krwSuspects[0].usd).toBeUndefined();
    expect(await count()).toBe(0);
    const noRate = await upload(superCookie, 'apply', FIXTURE);
    expect(noRate.statusCode).toBe(400);
    expect(noRate.json().error).toMatchObject({ code: 'LEGACY_KRW_RATE_REQUIRED', details: { count: 1 } });
    expect(await count()).toBe(0);
    expect((await upload(superCookie, 'preview', FIXTURE, 0)).statusCode).toBe(400); // rate must be positive

    const ratePreview = (await upload(superCookie, 'preview', FIXTURE, 1400)).json().data;
    expect(ratePreview).toMatchObject({
      krwRateRequired: false,
      krwConverted: 1,
      krwSuspects: [{ row: 5, id: legacyId(4), amount: 150000, usd: 107.14 }],
    });
    expect(await count()).toBe(0);

    const apply = await upload(superCookie, 'apply', FIXTURE, 1400);
    const data = apply.json().data;
    expect(data).toMatchObject({
      mode: 'apply',
      inserted: 5,
      paymentsInserted: 2,
      byStatus: { CONFIRMED: 4, CANCELLED: 1 },
      corrected: [{ row: 9, id: legacyId(8), from: '18:15', to: '18:00' }],
      depositAmounts: { count: 3, min: 100, max: 120, sum: 327.14 },
      krwConverted: 1,
    });
    // Unknown branch is a row-level reject (no seeding in the API path); report is PII-free.
    expect(data.rejected).toContainEqual({ row: 6, id: legacyId(5), reasons: [`unknown branch_id "00000000-0000-4000-8000-000000000999"`] });
    expect(JSON.stringify(data)).not.toMatch(/Test Guest|example\.com|4155550/);
    const payments = await h.db
      .select()
      .from(reservationPayments)
      .where(inArray(reservationPayments.reservationId, [legacyId(3), legacyId(4)]));
    expect(Object.fromEntries(payments.map((p) => [p.reservationId, [p.provider, p.status, p.authorizedAmount]]))).toEqual({
      [legacyId(3)]: ['legacy_squarespace', 'VOIDED', '120.00'],
      [legacyId(4)]: ['legacy_squarespace', 'VOIDED', '107.14'],
    });
    const krwRow = async () => (await h.db.select().from(reservations).where(eq(reservations.id, legacyId(4))))[0]!;
    const krwNotes = `no-show (memo only)\n${memo('150,000', '1,400', '107.14')}`;
    expect(await krwRow()).toMatchObject({ depositAmount: '107.14', internalNotes: krwNotes });
    const [log] = await h.db
      .select()
      .from(activityLogs)
      .where(and(eq(activityLogs.action, 'LEGACY_RESERVATION_IMPORT'), eq(activityLogs.status, 'SUCCESS')));
    expect(log!.changesJson).toEqual({ rows: 9, inserted: 5, existing: 0, rejected: 4, paymentsInserted: 2, krwConverted: 1, depositCorrected: 0, privateNoteMarked: 0, legacyDepositPending: 0, legacyDepositManual: 1, legacyDepositManualIds: [legacyId(2)], krwPerUsd: 1400 });
    expect(log).toMatchObject({ status: 'SUCCESS', targetSummary: '레거시 예약 가져오기 · 신규 5건 · 기존 0건 · 거부 4건' });
    expect(await h.db.select().from(outboxJobs)).toHaveLength(0); // no guest email/telegram queued

    const again = (await upload(superCookie, 'apply', FIXTURE, 1400)).json().data;
    expect(again).toMatchObject({ inserted: 0, existing: 5, paymentsInserted: 0, privateNoteMarkers: [] });
    expect(await count()).toBe(5);
    expect((await krwRow()).internalNotes).toBe(krwNotes); // memo not duplicated
  });

  it('converts a KRW deposit with an empty staff memo and rounds to cents', async () => {
    const rid = legacyId(6).replace('0006', '0060');
    const csv = `id,branch_id,reservation_date,customer_name,pax,status,deposit_status,deposit_amount,created_at\n${rid},${BRANCH},2025-04-03 18:00:00,Guest,2,confirm,confirm,"125,000",2025-03-01 10:00:00\n`;
    const data = (await upload(superCookie, 'apply', csv, 1400)).json().data;
    // 125000 / 1400 = 89.2857... -> 89.29
    expect(data).toMatchObject({ inserted: 1, krwConverted: 1, krwSuspects: [{ row: 2, id: rid, amount: 125000, usd: 89.29 }] });
    const [row] = await h.db.select().from(reservations).where(eq(reservations.id, rid));
    expect(row).toMatchObject({ depositAmount: '89.29', internalNotes: memo('125,000', '1,400', '89.29') });
    const [pay] = await h.db.select().from(reservationPayments).where(eq(reservationPayments.reservationId, rid));
    expect(pay!.authorizedAmount).toBe('89.29');
  });

  it('accepts created_at when booking_request_date is absent', async () => {
    const csv = `id,branch_id,reservation_date,customer_name,pax,status,created_at,extra\n${legacyId(7).replace('0007', '0070')},${BRANCH},2025-04-01 18:00:00,Guest,2,confirm,2025-03-01 10:00:00,x\n`;
    const res = await upload(superCookie, 'apply', csv);
    expect(res.json().data).toMatchObject({ rows: 1, inserted: 1, rejected: [] });
  });

  it('holds rows with a phone number in pax until paxOverrides gives the party size', async () => {
    const pid = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
    const csv = [
      'id,branch_id,reservation_date,customer_name,pax,status,phone_number,internal_notes,created_at',
      `${pid(1)},${BRANCH},2025-05-01 18:00:00,Guest,9064206576,confirm,,,2025-03-01 10:00:00`,
      `${pid(2)},${BRANCH},2025-05-01 18:00:00,Guest,010-1234-5678,confirm,+82 10-9999-0000,vip,2025-03-01 10:00:00`,
      `${pid(3)},${BRANCH},2025-05-01 18:00:00,Guest,500,confirm,,,2025-03-01 10:00:00`,
      `${pid(4)},${BRANCH},2025-05-01 18:00:00,Guest,abc,confirm,,,2025-03-01 10:00:00`,
      '',
    ].join('\n');
    const preview = (await upload(superCookie, 'preview', csv)).json().data;
    expect(preview).toMatchObject({
      inserted: 0,
      paxNeedsInput: [
        { row: 2, id: pid(1), value: '9064206576' },
        { row: 3, id: pid(2), value: '010-1234-5678' },
      ],
    });
    expect(preview.rejected.map((r: { id: string }) => r.id)).toEqual([pid(3), pid(4)]); // other bad pax stay rejected

    const noInput = await upload(superCookie, 'apply', csv, undefined, { [pid(1)]: 12 });
    expect(noInput.statusCode).toBe(400);
    expect(noInput.json().error).toMatchObject({ code: 'LEGACY_PAX_INPUT_REQUIRED', details: { ids: [pid(2)] } });
    // A failed apply is still audited (FAILURE, code + ids only); preview never is.
    const failLogs = await h.db.select().from(activityLogs).where(eq(activityLogs.details, 'LEGACY_PAX_INPUT_REQUIRED'));
    expect(failLogs).toMatchObject([
      { action: 'LEGACY_RESERVATION_IMPORT', details: 'LEGACY_PAX_INPUT_REQUIRED', changesJson: { code: 'LEGACY_PAX_INPUT_REQUIRED', details: { ids: [pid(2)] } } },
    ]);
    expect(JSON.stringify(failLogs)).not.toMatch(/9064206576|010-1234/);
    expect((await upload(superCookie, 'preview', csv, undefined, { [pid(1)]: 101 })).statusCode).toBe(400); // 1-100 only

    const overrides = { [pid(1)]: 12, [pid(2)]: 3 };
    expect((await upload(superCookie, 'preview', csv, undefined, overrides)).json().data).toMatchObject({ inserted: 2, paxNeedsInput: [] });
    expect((await upload(superCookie, 'apply', csv, undefined, overrides)).json().data).toMatchObject({ inserted: 2, paxNeedsInput: [] });
    const rows = await h.db.select().from(reservations).where(inArray(reservations.id, [pid(1), pid(2)]));
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[pid(1)]).toMatchObject({
      pax: 12,
      guestPhone: normalizePhone('9064206576').phone, // moved: phone_number was empty
      internalNotes: '[이관] 원본 인원 칸의 전화번호 형식 값(9064206576)을 전화번호로 옮김, 인원 12명은 이관 시 입력',
    });
    expect(byId[pid(2)]).toMatchObject({
      pax: 3,
      guestPhone: '+821099990000', // existing phone kept
      internalNotes: 'vip\n[이관] 원본 인원 칸에 전화번호 형식 값(010-1234-5678)이 있어 메모로 보존(기존 전화번호 유지), 인원 3명은 이관 시 입력',
    });
  });

  it('rejects a row that would give a guest a second upcoming reservation (same email or phone)', async () => {
    const did = (n: number) => `dddddddd-0000-4000-8000-00000000000${n}`;
    const head = 'id,branch_id,reservation_date,customer_name,pax,phone_number,email,status,created_at';
    const row = (n: number, date: string, phone: string, email: string, status = 'confirm') =>
      `${did(n)},${BRANCH},${date} 18:00:00,Guest ${n},2,'${phone},${email},${status},2026-01-01 10:00:00`;
    const csv = [
      head,
      row(1, '2099-05-01', '+14155550801', 'dup.guest@example.com'),
      row(2, '2099-05-02', '+14155550802', 'DUP.GUEST@example.com'), // same email
      row(3, '2099-05-03', '+14155550801', 'other@example.com'), // same phone
      row(4, '2020-05-01', '+14155550801', 'dup.guest@example.com'), // past visit: history, kept
      row(5, '2099-05-04', '+14155550801', 'dup.guest@example.com', 'cancel'), // cancelled: kept
    ].join('\n');
    const data = (await upload(superCookie, 'apply', csv)).json().data;
    expect(data.inserted).toBe(3);
    const reason = ['guest already has an upcoming reservation (same email or phone)'];
    expect(data.rejected).toEqual([
      { row: 3, id: did(2), reasons: reason },
      { row: 4, id: did(3), reasons: reason },
    ]);
    // Re-applying keeps the same rows: an already imported reservation does not block itself.
    expect((await upload(superCookie, 'apply', csv)).json().data).toMatchObject({ inserted: 0, existing: 3 });
  });

  it('marks every legacy reservation in private_notes: new imports, and existing rows once on re-upload', async () => {
    const mid = (n: number) => `eeeeeeee-0000-4000-8000-00000000000${n}`;
    const csv = [
      'id,branch_id,reservation_date,customer_name,pax,status,private_notes,created_at',
      `${mid(1)},${BRANCH},2025-04-05 18:00:00,Guest,2,confirm,,2025-03-01 10:00:00`,
      `${mid(2)},${BRANCH},2025-04-05 19:00:00,Guest,2,confirm,original,2025-03-01 10:00:00`,
      `${mid(3)},${BRANCH},2025-04-05 20:00:00,Guest,2,confirm,,2025-03-01 10:00:00`,
    ].join('\n');
    const rows = async () =>
      Object.fromEntries((await h.db.select().from(reservations).where(inArray(reservations.id, [1, 2, 3].map(mid)))).map((r) => [r.id, r]));
    expect((await upload(superCookie, 'apply', csv)).json().data).toMatchObject({ inserted: 3, privateNoteMarkers: [] });
    let r = await rows();
    expect([r[mid(1)]!.privateNotes, r[mid(2)]!.privateNotes]).toEqual([LEGACY_PRIVATE_NOTE_MARKER, `${LEGACY_PRIVATE_NOTE_MARKER}\noriginal`]);

    // Imported before the marker rule; row 2 edited in the console since; row 3 already marked.
    await h.db.update(reservations).set({ privateNotes: null }).where(eq(reservations.id, mid(1)));
    await h.db.update(reservations).set({ privateNotes: 'console edit\nline 2' }).where(eq(reservations.id, mid(2)));
    const before = await rows();
    const preview = (await upload(superCookie, 'preview', csv)).json().data;
    expect(preview).toMatchObject({ inserted: 0, existing: 3 });
    expect(preview.privateNoteMarkers).toEqual([1, 2].map((n) => ({ id: mid(n), reservationCode: before[mid(n)]!.reservationCode })));
    expect(await rows()).toEqual(before); // preview wrote nothing

    const apply = (await upload(superCookie, 'apply', csv)).json().data;
    expect(apply.privateNoteMarkers.map((m: { id: string }) => m.id)).toEqual([mid(1), mid(2)]);
    r = await rows();
    expect(r[mid(1)]).toMatchObject({ privateNotes: LEGACY_PRIVATE_NOTE_MARKER, version: before[mid(1)]!.version });
    expect(r[mid(2)]).toMatchObject({ privateNotes: `${LEGACY_PRIVATE_NOTE_MARKER}\nconsole edit\nline 2`, version: before[mid(2)]!.version });
    expect(r[mid(3)]).toEqual(before[mid(3)]);
    const logs = await h.db.select().from(activityLogs).where(eq(activityLogs.action, 'LEGACY_RESERVATION_IMPORT'));
    expect(logs.at(-1)!.changesJson).toMatchObject({ privateNoteMarked: 2, privateNoteMarkedIds: [mid(1), mid(2)] });

    const marked = await rows();
    expect((await upload(superCookie, 'apply', csv)).json().data.privateNoteMarkers).toEqual([]);
    expect(await rows()).toEqual(marked); // idempotent
  });

  it('turns a DB failure into a rolled-back 422 without echoing CSV content', async () => {
    // numeric(10,2) overflow: the driver error would carry every insert parameter.
    const csv = `id,branch_id,reservation_date,customer_name,pax,status,deposit_status,deposit_amount,created_at\n${legacyId(8).replace('0008', '0080')},${BRANCH},2025-04-02 18:00:00,${MARKER},2,confirm,confirm,9999999999,2025-03-01 10:00:00\n`;
    const before = await count();
    const res = await upload(superCookie, 'apply', csv, 1); // a KRW suspect: rate 1 keeps the overflowing value
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: 'LEGACY_IMPORT_FAILED', details: { dbCode: '22003' } });
    expect(res.body).not.toContain(MARKER);
    expect(await count()).toBe(before);
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('\n')).not.toContain(MARKER);
  });
});
