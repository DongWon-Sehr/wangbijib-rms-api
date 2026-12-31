import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { branches, reservationReads, type AdminRole } from '../../infra/db/schema/index.js';
import { CONSOLE_ORIGIN, createAdmin, sessionCookie, startHarness, type Harness } from '../../test-support/harness.js';

// Each admin create needs its own guest: one upcoming active reservation per email/phone.
let phoneSeq = 1000;
const uniquePhone = () => `+1415555${phoneSeq++}`;

// Table-driven / burst tests issue hundreds of requests; the 5s default flakes under full-suite load.
vi.setConfig({ testTimeout: 60_000 });

// Table-driven CSRF + RBAC coverage over every live admin route.
//  - CSRF: security-rbac-and-privacy-policy.md 1.3 "CSRF 방어", reservation-api.md 5.1.
//  - Role matrix: security-rbac-and-privacy-policy.md 2.1 / 2.3 (VIEWER read-only except personal read/dismiss).
//  - Branch scope: security-rbac-and-privacy-policy.md 2.1 "미할당 지점 접근 시 403 FORBIDDEN_BRANCH".
// When you add an admin route, add it to ROUTES below (the coverage test fails otherwise).

type Ctx = { branchA: string; branchB: string };
interface RouteSpec {
  min: AdminRole; // minimum role per policy 2.1
  doc: string; // policy 2.1 row
  query?: (c: Ctx) => string;
  params?: (c: Ctx) => Record<string, string>;
  payload?: (c: Ctx) => unknown;
  sse?: boolean;
  /** Real super admin only: other roles get 403 FORBIDDEN_SUPER_ADMIN_ONLY instead of FORBIDDEN. */
  superOnly?: boolean;
}

const rid = () => ({ id: randomUUID() });
const hours = Array.from({ length: 7 }, (_, d) => ({ dayOfWeek: d, isClosed: false, openTime: '11:30', closeTime: '21:00' }));

const ROUTES: Record<string, RouteSpec> = {
  'GET /api/v1/admin/auth/me': { min: 'VIEWER', doc: '1.3 session' },
  'POST /api/v1/admin/auth/logout': { min: 'VIEWER', doc: '1.3 session' },
  // Test mode: real ADMIN only, checked on the real role (test-mode.int.test.ts covers the override itself).
  'PUT /api/v1/admin/auth/test-mode': { min: 'ADMIN', doc: '1.3 session (테스트 모드)', payload: () => ({ role: 'VIEWER' }) },
  'DELETE /api/v1/admin/auth/test-mode': { min: 'ADMIN', doc: '1.3 session (테스트 모드)' },
  'PATCH /api/v1/admin/auth/me': { min: 'VIEWER', doc: '1.3 session (내 이름 변경)', payload: () => ({ name: 'Matrix Name' }) },
  'GET /api/v1/admin/calendar': { min: 'VIEWER', doc: '예약 조회', query: () => 'dateFrom=2026-12-01&dateTo=2026-12-31' },
  'GET /api/v1/admin/reservations': { min: 'VIEWER', doc: '예약 조회' },
  'GET /api/v1/admin/reservations/duplicate-groups': { min: 'VIEWER', doc: '예약 조회' },
  'GET /api/v1/admin/reservations/{id}': { min: 'VIEWER', doc: '예약 조회', params: rid },
  'POST /api/v1/admin/reservations': {
    min: 'MANAGER',
    doc: '예약 수동 생성',
    payload: (c) => ({
      branchId: c.branchA,
      reservedDate: '2026-12-28',
      slotTime: '18:00',
      pax: 2,
      guestName: 'Matrix Guest',
      guestEmail: `m-${randomUUID().slice(0, 8)}@example.com`,
      guestPhone: uniquePhone(),
    }),
  },
  'PATCH /api/v1/admin/reservations/{id}': { min: 'MANAGER', doc: '예약 수정 / 상태', params: rid, payload: () => ({ version: 1, pax: 3 }) },
  'PATCH /api/v1/admin/reservations/{id}/status': {
    min: 'MANAGER',
    doc: '예약 수정 / 상태',
    params: rid,
    payload: () => ({ version: 1, status: 'CANCELLED', reason: 'matrix test' }),
  },
  'POST /api/v1/admin/reservations/{id}/transfer': {
    min: 'MANAGER',
    doc: '예약 지점 이동',
    params: rid,
    payload: (c) => ({ version: 1, targetBranchId: c.branchA, reason: 'matrix test' }),
  },
  'DELETE /api/v1/admin/reservations/{id}/transfer-request': { min: 'MANAGER', doc: '예약 수정 / 상태', params: rid },
  'DELETE /api/v1/admin/reservations/{id}': { min: 'ADMIN', doc: '예약 삭제', params: rid },
  'POST /api/v1/admin/reservations/{id}/read': { min: 'VIEWER', doc: '개인 읽음 처리 (2.3 예외)', params: rid },
  'POST /api/v1/admin/reservations/read-all': { min: 'VIEWER', doc: '개인 읽음 처리 (2.3 예외)' },
  'GET /api/v1/admin/events': { min: 'VIEWER', doc: '실시간 이벤트 구독 (SSE)', sse: true },
  'GET /api/v1/admin/notifications/counts': { min: 'VIEWER', doc: '예약 조회 (알림 요약)' },
  'GET /api/v1/admin/notifications/items': { min: 'VIEWER', doc: '예약 조회 (알림 요약)' },
  'GET /api/v1/admin/notifications/activity': { min: 'VIEWER', doc: '예약 알림 피드' },
  'DELETE /api/v1/admin/notifications/items/{id}': {
    min: 'VIEWER',
    doc: '예약 알림 피드 (2.3 예외)',
    params: () => ({ id: 'user:00000000-0000-4000-8000-000000000001' }),
  },
  'POST /api/v1/admin/notifications/items/clear': { min: 'VIEWER', doc: '예약 알림 피드 (2.3 예외)' },
  'DELETE /api/v1/admin/notifications/activity/{id}': { min: 'VIEWER', doc: '예약 알림 피드 (2.3 예외)', params: rid },
  'POST /api/v1/admin/notifications/activity/clear': { min: 'VIEWER', doc: '예약 알림 피드 (2.3 예외)' },
  'GET /api/v1/admin/push/config': { min: 'VIEWER', doc: '웹 푸시 (본인 기기)' },
  'PUT /api/v1/admin/push/subscription': {
    min: 'VIEWER',
    doc: '웹 푸시 (본인 기기)',
    payload: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/matrix', keys: { p256dh: 'k', auth: 'a' } }),
  },
  'DELETE /api/v1/admin/push/subscription': {
    min: 'VIEWER',
    doc: '웹 푸시 (본인 기기)',
    payload: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/matrix' }),
  },
  'POST /api/v1/admin/reservations/{id}/email/correct-and-resend': {
    min: 'MANAGER',
    doc: '알림 / 메일 발송',
    params: rid,
    payload: () => ({ newEmail: 'fixed@example.com' }),
  },
  'POST /api/v1/admin/reservations/{id}/email/send-template': {
    min: 'MANAGER',
    doc: '알림 / 메일 발송',
    params: rid,
    payload: () => ({ systemTemplate: 'BOOKING_CONFIRMED' }),
  },
  'POST /api/v1/admin/reservations/{id}/deposit/void': { min: 'MANAGER', doc: '예약금 해제 / 노쇼 승인', params: rid, payload: () => ({}) },
  'POST /api/v1/admin/reservations/{id}/deposit/capture': { min: 'MANAGER', doc: '예약금 해제 / 노쇼 승인', params: rid, payload: () => ({}) },
  'POST /api/v1/admin/reservations/{id}/deposit/refund': {
    min: 'MANAGER',
    doc: '예약금 환불',
    params: rid,
    payload: () => ({ refundRate: 100, reason: 'matrix test' }),
  },
  'POST /api/v1/admin/reservations/{id}/deposit/legacy-refunded': { min: 'ADMIN', doc: '레거시 예약금 환불 기록', params: rid, payload: () => ({}) },
  'POST /api/v1/admin/reservations/{id}/deposit/legacy-paid': { min: 'ADMIN', doc: '레거시 예약금 결제 기록', params: rid, payload: () => ({ amountUsd: 100 }) },
  'GET /api/v1/admin/branches': { min: 'VIEWER', doc: '지점 정책 (조회)' },
  'PATCH /api/v1/admin/branches/{id}': {
    min: 'MANAGER',
    doc: '지점 정책 · 영업시간 수정',
    params: (c) => ({ id: c.branchA }),
    payload: () => ({ maxPax: 30 }),
  },
  'PUT /api/v1/admin/branches/{id}/operating-hours': {
    min: 'MANAGER',
    doc: '지점 정책 · 영업시간 수정',
    params: (c) => ({ id: c.branchA }),
    payload: () => ({ hours }),
  },
  'GET /api/v1/admin/slots/defaults': { min: 'VIEWER', doc: '슬롯 (조회만)', query: (c) => `branchId=${c.branchA}` },
  'PUT /api/v1/admin/slots/defaults': {
    min: 'MANAGER',
    doc: '슬롯 목록 / 정원',
    query: (c) => `branchId=${c.branchA}`,
    payload: () => ({ slots: [{ slotTime: '18:00', capacity: 2 }] }),
  },
  'GET /api/v1/admin/slots/overrides': {
    min: 'VIEWER',
    doc: '슬롯 (조회만)',
    query: (c) => `branchId=${c.branchA}&dateFrom=2026-12-01&dateTo=2026-12-31`,
  },
  'PATCH /api/v1/admin/slots/overrides': {
    min: 'MANAGER',
    doc: '슬롯 오버라이드',
    payload: (c) => ({ branchId: c.branchA, dates: ['2026-12-30'], slotTimes: ['18:00'], capacity: 1 }),
  },
  'GET /api/v1/admin/holidays': { min: 'VIEWER', doc: '공휴일 조회' },
  'POST /api/v1/admin/holidays': { min: 'ADMIN', doc: '공휴일 관리 · 동기화', payload: () => ({ holidayDate: '2026-12-31', name: '테스트' }) },
  'PATCH /api/v1/admin/holidays/{date}': {
    min: 'ADMIN',
    doc: '공휴일 관리 · 동기화',
    params: () => ({ date: '2026-12-31' }),
    payload: () => ({ name: '테스트2' }),
  },
  'DELETE /api/v1/admin/holidays/{date}': { min: 'ADMIN', doc: '공휴일 관리 · 동기화', params: () => ({ date: '2026-11-30' }) },
  'POST /api/v1/admin/holidays/sync': { min: 'ADMIN', doc: '공휴일 관리 · 동기화', payload: () => ({ year: 2026 }) },
  'GET /api/v1/admin/mail-templates': { min: 'VIEWER', doc: '수동 메일 템플릿 (조회만)' },
  'POST /api/v1/admin/mail-templates': {
    min: 'ADMIN',
    doc: '수동 메일 템플릿',
    payload: () => ({ name: 'T', subject: 'S', bodyHtml: '<p>B</p>' }),
  },
  'POST /api/v1/admin/mail-templates/preview': {
    min: 'VIEWER',
    doc: '수동 메일 템플릿 (조회만)',
    payload: () => ({ subject: 'S', bodyHtml: '<p>B</p>' }),
  },
  'PATCH /api/v1/admin/mail-templates/{id}': { min: 'ADMIN', doc: '수동 메일 템플릿', params: rid, payload: () => ({ name: 'T2' }) },
  'DELETE /api/v1/admin/mail-templates/{id}': { min: 'ADMIN', doc: '수동 메일 템플릿', params: rid },
  'GET /api/v1/admin/mail-template-presets': { min: 'VIEWER', doc: '메일 템플릿 프리셋 블록 (조회만)' },
  'GET /api/v1/admin/system-mail-templates': { min: 'VIEWER', doc: '자동 메일 템플릿 (조회만)' },
  'PUT /api/v1/admin/system-mail-templates/{code}': {
    min: 'ADMIN',
    doc: '자동 메일 템플릿 수정',
    params: () => ({ code: 'VISIT_REMINDER' }),
    payload: () => ({ subject: 'S', bodyHtml: '<p>B</p>' }),
  },
  'GET /api/v1/admin/mail-signature': { min: 'VIEWER', doc: '공용 메일 서명 (조회만)' },
  'PUT /api/v1/admin/mail-signature': { min: 'ADMIN', doc: '공용 메일 서명', payload: () => ({ bodyHtml: '<p>S</p>' }) },
  'GET /api/v1/admin/payment-providers': { min: 'ADMIN', doc: '결제 연동(PG) 설정 조회' },
  'PATCH /api/v1/admin/payment-providers/{code}': {
    min: 'ADMIN',
    doc: '결제 연동(PG) 켜기(연동 확인 후)·끄기',
    params: () => ({ code: 'paypal' }),
    payload: () => ({ enabled: true }),
  },
  'PATCH /api/v1/admin/site-settings': {
    min: 'ADMIN',
    doc: '예약 사이트 표시 옵션(전 지점 지도) 켜기·끄기',
    payload: () => ({ allLocationsMap: true }),
  },
  'PATCH /api/v1/admin/booking-policy': {
    min: 'ADMIN',
    doc: '예약 정책 (전 지점 공통)',
    payload: () => ({ modifyCutoffMinutes: 30 }),
  },
  'GET /api/v1/admin/telegram-channels': { min: 'ADMIN', doc: '본사 텔레그램 채널 ID' },
  'PATCH /api/v1/admin/telegram-channels/{code}': {
    min: 'ADMIN',
    doc: '본사 텔레그램 채널 ID',
    params: () => ({ code: 'ALERT' }),
    payload: () => ({ chatId: '-100MATRIX' }),
  },
  'GET /api/v1/admin/users': { min: 'ADMIN', doc: '사용자·권한·승인' },
  'PATCH /api/v1/admin/users/{id}': { min: 'ADMIN', doc: '사용자·권한·승인', params: rid, payload: () => ({ role: 'VIEWER' }) },
  'GET /api/v1/admin/activity-logs': { min: 'ADMIN', doc: '감사 로그' },
  'GET /api/v1/admin/analytics/overview': { min: 'MANAGER', doc: '예약 통계', query: () => 'dateFrom=2026-12-01&dateTo=2026-12-31' },
  'GET /api/v1/admin/settlements': { min: 'MANAGER', doc: '지점별 정산', query: () => 'from=2026-12-01&to=2026-12-31' },
  'GET /api/v1/admin/settlements/months': { min: 'MANAGER', doc: '정산 월별 현황' },
  'POST /api/v1/admin/settlements/confirm': { min: 'ADMIN', doc: '정산 확정', payload: () => ({ dryRun: true }) },
  'GET /api/v1/admin/settlements/statements': { min: 'MANAGER', doc: '정산서', query: () => 'from=2026-11&to=2026-12' },
  'POST /api/v1/admin/settlements/statements/pay': { min: 'ADMIN', doc: '정산 완료', payload: () => ({ ids: [randomUUID()], paidOn: '2026-12-01' }) },
  'POST /api/v1/admin/settlements/statements/unpay': { min: 'ADMIN', doc: '완료 취소', payload: () => ({ ids: [randomUUID()], reason: 'x' }) },
  'POST /api/v1/admin/settlements/statements/cancel': { min: 'ADMIN', doc: '확정 취소', payload: () => ({ ids: [randomUUID()], reason: 'x' }) },
  'PATCH /api/v1/admin/settlements/charges/{chargeId}': {
    min: 'ADMIN',
    doc: '레거시 결제 연결',
    params: () => ({ chargeId: randomUUID() }),
    payload: () => ({ mapping: 'UNMAPPED' }),
  },
  'POST /api/v1/admin/branches': {
    min: 'ADMIN',
    doc: '지점 관리 (생성)',
    payload: () => ({ slug: `matrix-${randomUUID().slice(0, 6)}`, nameI18n: { en: 'Matrix', ko: '매트릭스' } }),
  },
  'PUT /api/v1/admin/branches/order': {
    min: 'ADMIN',
    doc: '지점 노출 순서',
    // An unknown id passes the guard and stops at BRANCH_LIST_MISMATCH (400), so nothing is reordered.
    payload: () => ({ branchIds: [randomUUID()] }),
  },
  'GET /api/v1/admin/slots/effective': {
    min: 'VIEWER',
    doc: '슬롯 (조회만)',
    query: (c) => `branchId=${c.branchA}&dateFrom=2026-12-01&dateTo=2026-12-07`,
  },
  'GET /api/v1/admin/emails/bounced': { min: 'VIEWER', doc: '예약 조회 (바운스 목록)' },
  'POST /api/v1/admin/users': {
    min: 'ADMIN',
    doc: '사용자·권한·승인',
    payload: (c) => ({ email: `u-${randomUUID().slice(0, 8)}@wangbijib.test`, name: 'New User', role: 'VIEWER', branchIds: [c.branchA] }),
  },
  'POST /api/v1/admin/users/{id}/approve': {
    min: 'ADMIN',
    doc: '사용자·권한·승인',
    params: rid,
    payload: (c) => ({ role: 'VIEWER', branchIds: [c.branchA] }),
  },
  'POST /api/v1/admin/users/{id}/reject': { min: 'ADMIN', doc: '사용자·권한·승인', params: rid, payload: () => ({ reason: 'matrix test' }) },
  'POST /api/v1/admin/users/{id}/reopen': { min: 'ADMIN', doc: '사용자·권한·승인', params: rid, payload: () => ({ reason: 'matrix test' }) },
  // Super admin only (ADMIN + BOOTSTRAP_ADMIN_EMAIL): the matrix ADMIN is the bootstrap account; other ADMINs → legacy-import.int.test.ts.
  'POST /api/v1/admin/migration/reservations': { min: 'ADMIN', doc: '레거시 마이그레이션', payload: () => ({ mode: 'preview', csv: 'id\n' }) },
};
const SUPER_ADMIN_EMAIL = 'matrix-super@wangbijib.test';

// Public OAuth login callbacks/start: no session, not cookie-authenticated.
const NON_SESSION_ADMIN_ROUTES = new Set([
  'GET /api/v1/admin/auth/oauth/{provider}/start',
  'POST /api/v1/admin/auth/google',
  'POST /api/v1/admin/auth/kakao',
]);

const RANK: Record<AdminRole, number> = { VIEWER: 1, MANAGER: 2, ADMIN: 3 };
const ROLES: AdminRole[] = ['VIEWER', 'MANAGER', 'ADMIN'];

describe('Admin CSRF + RBAC matrix (PostgreSQL integration)', () => {
  let h: Harness;
  let ctx: Ctx;
  const users = {} as Record<AdminRole, string>;
  let liveRoutes: string[];

  beforeAll(async () => {
    h = await startHarness({ env: { BOOTSTRAP_ADMIN_EMAIL: SUPER_ADMIN_EMAIL } });
    const [a] = await h.db.select().from(branches).where(eq(branches.slug, 'myeongdong-central'));
    const [b] = await h.db.select().from(branches).where(eq(branches.slug, 'jongno'));
    ctx = { branchA: a!.id, branchB: b!.id };
    users.ADMIN = await createAdmin(h, 'ADMIN', [], SUPER_ADMIN_EMAIL, true);
    users.MANAGER = await createAdmin(h, 'MANAGER', [ctx.branchA]);
    users.VIEWER = await createAdmin(h, 'VIEWER', [ctx.branchA]);
    await h.app.ready();
    const doc = h.app.swagger() as { paths: Record<string, Record<string, unknown>> };
    liveRoutes = Object.entries(doc.paths)
      .filter(([p]) => p.startsWith('/api/v1/admin/'))
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`))
      .filter((r) => !NON_SESSION_ADMIN_ROUTES.has(r));
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  function request(key: string, spec: RouteSpec, headers: Record<string, string>) {
    const [method, rawPath] = key.split(' ') as [string, string];
    let url = rawPath;
    for (const [k, v] of Object.entries(spec.params?.(ctx) ?? {})) url = url.replace(`{${k}}`, v);
    const q = spec.query?.(ctx);
    if (q) url += `?${q}`;
    const payload = spec.payload?.(ctx);
    return h.app.inject({
      method: method as 'GET',
      url,
      headers: { 'idempotency-key': randomUUID(), ...headers },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  }

  it('every live session-authenticated admin route has a matrix entry (and no stale entries)', () => {
    const missing = liveRoutes.filter((r) => !ROUTES[r]);
    const stale = Object.keys(ROUTES).filter((r) => !liveRoutes.includes(r));
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it('unauthenticated requests get 401 UNAUTHORIZED on every admin route', async () => {
    const failures: string[] = [];
    for (const [key, spec] of Object.entries(ROUTES)) {
      const res = await request(key, spec, { origin: CONSOLE_ORIGIN });
      if (res.statusCode !== 401 || res.json().error.code !== 'UNAUTHORIZED') failures.push(`${key} → ${res.statusCode} ${res.body.slice(0, 120)}`);
    }
    expect(failures).toEqual([]);
  });

  it('a revoked/unknown session cookie gets 401 on every admin route', async () => {
    const failures: string[] = [];
    for (const [key, spec] of Object.entries(ROUTES)) {
      const res = await request(key, spec, { origin: CONSOLE_ORIGIN, cookie: 'wbj_local_sid=bogus' });
      if (res.statusCode !== 401) failures.push(`${key} → ${res.statusCode}`);
    }
    expect(failures).toEqual([]);
  });

  describe('CSRF: every state-changing admin route rejects bad/missing Origin (policy 1.3)', () => {
    const cases: Array<[string, Record<string, string>, string]> = [
      ['foreign Origin', { origin: 'https://evil.example.com' }, 'CSRF_ORIGIN_MISMATCH'],
      ['look-alike Origin prefix', { origin: `${CONSOLE_ORIGIN}.evil.example.com` }, 'CSRF_ORIGIN_MISMATCH'],
      ['Origin: null', { origin: 'null' }, 'CSRF_ORIGIN_MISMATCH'],
      ['booking (not console) Origin', { origin: 'http://localhost:5174' }, 'CSRF_ORIGIN_MISMATCH'],
      ['foreign Referer, no Origin', { referer: 'https://evil.example.com/x' }, 'CSRF_ORIGIN_MISMATCH'],
      ['malformed Referer', { referer: 'not a url' }, 'CSRF_ORIGIN_MISMATCH'],
      ['no Origin and no Referer', {}, 'CSRF_ORIGIN_REQUIRED'],
    ];

    for (const [label, headers, code] of cases) {
      it(`${label} → 403 ${code}`, async () => {
        const cookie = await sessionCookie(h, users.ADMIN);
        const failures: string[] = [];
        let checked = 0;
        for (const [key, spec] of Object.entries(ROUTES)) {
          if (key.startsWith('GET ')) continue;
          checked += 1;
          const res = await request(key, spec, { cookie, ...headers });
          if (res.statusCode !== 403 || res.json().error.code !== code) failures.push(`${key} → ${res.statusCode} ${res.body.slice(0, 120)}`);
        }
        expect(checked).toBeGreaterThan(20);
        expect(failures).toEqual([]);
      });
    }

    it('a same-origin Referer (no Origin) passes the CSRF check', async () => {
      const failures: string[] = [];
      for (const [key, spec] of Object.entries(ROUTES)) {
        if (key.startsWith('GET ')) continue;
        const cookie = await sessionCookie(h, users.ADMIN);
        const res = await request(key, spec, { cookie, referer: `${CONSOLE_ORIGIN}/reservations` });
        if (res.statusCode === 403 && String(res.json().error.code).startsWith('CSRF_')) failures.push(key);
      }
      expect(failures).toEqual([]);
    });

    it('safe GET routes do not require Origin', async () => {
      const cookie = await sessionCookie(h, users.ADMIN);
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/admin/auth/me', headers: { cookie } });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('role matrix (policy 2.1 / 2.3)', () => {
    for (const role of ROLES) {
      it(`${role}: denied routes → 403 FORBIDDEN, allowed routes pass the guard`, async () => {
        const failures: string[] = [];
        for (const [key, spec] of Object.entries(ROUTES)) {
          const allowed = RANK[role] >= RANK[spec.min];
          if (spec.sse && allowed) continue; // stream never ends under inject; covered by notifications.int.test.ts
          const cookie = await sessionCookie(h, users[role]);
          const res = await request(key, spec, { cookie, origin: CONSOLE_ORIGIN });
          const code = res.statusCode >= 400 ? res.json().error?.code : undefined;
          if (allowed) {
            // Passing the guard: anything but 401/403 (404 for random ids, 400/409 for domain rules is fine).
            if (res.statusCode === 401 || res.statusCode === 403) failures.push(`${key} [${spec.doc}] expected allowed, got ${res.statusCode} ${code}`);
            if (res.statusCode === 400 && code === 'VALIDATION_ERROR' && res.json().error.details?.issues)
              failures.push(`${key} fixture payload invalid: ${res.body.slice(0, 200)}`);
          } else if (res.statusCode !== 403 || code !== (spec.superOnly ? 'FORBIDDEN_SUPER_ADMIN_ONLY' : 'FORBIDDEN')) {
            failures.push(`${key} [${spec.doc}] expected 403 FORBIDDEN, got ${res.statusCode} ${code}`);
          }
        }
        expect(failures).toEqual([]);
      });
    }
  });

  describe('branch scope (policy 2.1 "할당 지점")', () => {
    let resB: string;
    let resA: string;

    beforeAll(async () => {
      const admin = await sessionCookie(h, users.ADMIN);
      const create = async (branchId: string, email: string) => {
        const res = await h.app.inject({
          method: 'POST',
          url: '/api/v1/admin/reservations',
          headers: { cookie: admin, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
          payload: {
            branchId,
            reservedDate: '2026-12-29',
            slotTime: '18:00',
            pax: 2,
            guestName: 'Scope Guest',
            guestEmail: email,
            guestPhone: uniquePhone(),
          },
        });
        expect(res.statusCode, res.body).toBe(201);
        return res.json().data.id as string;
      };
      resB = await create(ctx.branchB, 'scope-b@example.com');
      resA = await create(ctx.branchA, 'scope-a@example.com');
    });

    const reservationRoutes: Array<[string, string, unknown?]> = [
      ['GET', ''],
      ['PATCH', '', { version: 1, pax: 3 }],
      ['PATCH', '/status', { version: 1, status: 'CANCELLED', reason: 'scope test' }],
      ['DELETE', '/transfer-request'],
      ['POST', '/read'],
      ['POST', '/email/correct-and-resend', { newEmail: 'scope-fixed@example.com' }],
      ['POST', '/email/send-template', { systemTemplate: 'BOOKING_CONFIRMED' }],
      ['POST', '/deposit/void', {}],
      ['POST', '/deposit/refund', { refundRate: 100, reason: 'scope test' }],
      ['POST', '/deposit/capture', {}],
    ];

    for (const role of ['MANAGER', 'VIEWER'] as const) {
      it(`${role} assigned to branch A cannot touch a branch-B reservation → 403 FORBIDDEN_BRANCH`, async () => {
        const failures: string[] = [];
        for (const [method, suffix, payload] of reservationRoutes) {
          const cookie = await sessionCookie(h, users[role]);
          const res = await h.app.inject({
            method: method as 'GET',
            url: `/api/v1/admin/reservations/${resB}${suffix}`,
            headers: { cookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
            ...(payload !== undefined ? { payload: payload as object } : {}),
          });
          const code = res.json().error?.code;
          // VIEWER may be stopped earlier by the role guard (FORBIDDEN) on write routes; both are 403.
          const ok = res.statusCode === 403 && (code === 'FORBIDDEN_BRANCH' || (role === 'VIEWER' && code === 'FORBIDDEN'));
          if (!ok) failures.push(`${method} ${suffix || '/'} → ${res.statusCode} ${code}`);
        }
        expect(failures).toEqual([]);
      });
    }

    it('branch-scoped list/calendar/notification endpoints never leak other-branch reservations', async () => {
      for (const role of ['MANAGER', 'VIEWER'] as const) {
        const cookie = await sessionCookie(h, users[role]);
        const list = await h.app.inject({ method: 'GET', url: '/api/v1/admin/reservations?pageSize=100', headers: { cookie } });
        expect(list.statusCode).toBe(200);
        const ids = (list.json().data as Array<{ id: string }>).map((r) => r.id);
        expect(ids).toContain(resA);
        expect(ids).not.toContain(resB);

        const cal = await h.app.inject({
          method: 'GET',
          url: '/api/v1/admin/calendar?dateFrom=2026-12-01&dateTo=2026-12-31',
          headers: { cookie },
        });
        expect(cal.statusCode).toBe(200);
        expect(cal.body).not.toContain(resB);

        const feed = await h.app.inject({ method: 'GET', url: '/api/v1/admin/notifications/activity', headers: { cookie } });
        expect(feed.statusCode).toBe(200);
        expect(feed.body).not.toContain(resB);
      }
    });

    it('read-all marks only assigned-branch reservations as read', async () => {
      const cookie = await sessionCookie(h, users.VIEWER);
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/admin/reservations/read-all',
        headers: { cookie, origin: CONSOLE_ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      const read = (
        await h.db.select().from(reservationReads).where(eq(reservationReads.userId, users.VIEWER))
      ).map((r) => r.reservationId);
      expect(read).toContain(resA);
      expect(read).not.toContain(resB);
    });

    it('branch-B slot/branch/analytics endpoints → 403 FORBIDDEN_BRANCH for a branch-A MANAGER', async () => {
      const B = ctx.branchB;
      const cases: Array<[string, string, unknown?]> = [
        ['GET', `/api/v1/admin/slots/defaults?branchId=${B}`],
        ['PUT', `/api/v1/admin/slots/defaults?branchId=${B}`, { slots: [{ slotTime: '18:00', capacity: 1 }] }],
        ['GET', `/api/v1/admin/slots/overrides?branchId=${B}&dateFrom=2026-12-01&dateTo=2026-12-31`],
        ['PATCH', '/api/v1/admin/slots/overrides', { branchId: B, dates: ['2026-12-30'], slotTimes: ['18:00'], capacity: 0 }],
        ['PATCH', `/api/v1/admin/branches/${B}`, { maxPax: 10 }],
        ['GET', `/api/v1/admin/slots/effective?branchId=${B}&dateFrom=2026-12-01&dateTo=2026-12-07`],
        ['GET', `/api/v1/admin/emails/bounced?branchId=${B}`],
        ['GET', `/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-31&branchIds=${B}`],
        ['GET', `/api/v1/admin/settlements?from=2026-12-01&to=2026-12-31&branchIds=${B}`],
        ['GET', `/api/v1/admin/settlements/statements?from=2026-11&to=2026-12&branchIds=${B}`],
        ['PUT', `/api/v1/admin/branches/${B}/operating-hours`, { hours }],
        [
          'POST',
          '/api/v1/admin/reservations',
          { branchId: B, reservedDate: '2026-12-28', slotTime: '18:00', pax: 2, guestName: 'X Y', guestEmail: 'x@example.com', guestPhone: '+14155550111' },
        ],
      ];
      const failures: string[] = [];
      for (const [method, url, payload] of cases) {
        const cookie = await sessionCookie(h, users.MANAGER);
        const res = await h.app.inject({
          method: method as 'GET',
          url,
          headers: { cookie, origin: CONSOLE_ORIGIN, 'idempotency-key': randomUUID() },
          ...(payload !== undefined ? { payload: payload as object } : {}),
        });
        if (res.statusCode !== 403 || res.json().error.code !== 'FORBIDDEN_BRANCH') failures.push(`${method} ${url} → ${res.statusCode} ${res.body.slice(0, 160)}`);
      }
      expect(failures).toEqual([]);
    });

    it('analytics never includes unassigned-branch data for a MANAGER', async () => {
      const cookie = await sessionCookie(h, users.MANAGER);
      const res = await h.app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-31&branchIds=${ctx.branchB}`,
        headers: { cookie },
      });
      expect(res.statusCode === 403 || res.json().data.summary.totalReservations === 0).toBe(true);
    });

    it('analytics with an unassigned branch in branchIds → 403 FORBIDDEN_BRANCH (reservation-api.md 8.5)', async () => {
      const cookie = await sessionCookie(h, users.MANAGER);
      for (const q of [`branchIds=${ctx.branchB}`, `branchIds=${ctx.branchA},${ctx.branchB}`]) {
        const res = await h.app.inject({
          method: 'GET',
          url: `/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-31&${q}`,
          headers: { cookie },
        });
        expect(res.statusCode).toBe(403);
      }
    });

    it('analytics `branchId` alias for an unassigned branch → 403 FORBIDDEN_BRANCH (reservation-api.md 8.5)', async () => {
      const cookie = await sessionCookie(h, users.MANAGER);
      const res = await h.app.inject({
        method: 'GET',
        url: `/api/v1/admin/analytics/overview?dateFrom=2026-12-01&dateTo=2026-12-31&branchId=${ctx.branchB}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(403);
    });

    it('MANAGER: telegramChatId is hidden in GET /admin/branches and writing it → 403 FORBIDDEN (policy 2.1 지점 텔레그램 채널 ID)', async () => {
      const mgr = await sessionCookie(h, users.MANAGER);
      const list = await h.app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: mgr } });
      expect(list.statusCode).toBe(200);
      for (const b of list.json().data as Array<Record<string, unknown>>) expect(b).not.toHaveProperty('telegramChatId');

      const patch = await h.app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/branches/${ctx.branchA}`,
        headers: { cookie: mgr, origin: CONSOLE_ORIGIN },
        payload: { telegramChatId: '-100HACK' },
      });
      expect(patch.statusCode).toBe(403);
      expect(patch.json().error.code).toBe('FORBIDDEN');

      const admin = await sessionCookie(h, users.ADMIN);
      const adminList = await h.app.inject({ method: 'GET', url: '/api/v1/admin/branches', headers: { cookie: admin } });
      expect((adminList.json().data as Array<Record<string, unknown>>)[0]).toHaveProperty('telegramChatId');
    });
  });
});
