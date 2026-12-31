import { and, asc, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getMailSignature, signatureFor } from '../notifications/signature.js';
import type { Db } from '../../infra/db/client.js';
import {
  activityLogs,
  adminSessions,
  adminUsers,
  branchOperatingHours,
  branches,
  emailLogs,
  mailSignature,
  mailTemplates,
  paymentProviderSettings,
  publicHolidays,
  reservationPayments,
  reservations,
  slotDefaults,
  slotOverrides,
  STAFF_VISIBLE_STATUSES,
  telegramChannels,
  userBranchPermissions,
  type ActorType,
  type I18nText,
  type AdminRole,
  type ApprovalStatus,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { resolveAllowedBranchFilter } from '../admin-reservations/query-service.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import { generateSlotTimes } from '../branches/policy.js';
import { suggestEmailCorrection } from '../notifications/email-typo.js';
import { sendSystemAlertTelegram, type OutboxDeps } from '../notifications/outbox.js';
import {
  brandLogoUrl,
  escapeHtml,
  formatDateEn,
  renderSystemEmail,
  renderVariables,
  SYSTEM_MAIL_TEMPLATES,
  wrapBrandEmailHtml,
  type SystemEmailTemplateCode,
  type TemplateContext,
} from '../notifications/templates.js';
import { deriveEmailBounceStatus } from '../notifications/status-helper.js';
import { addDaysYmd, formatKstDate, getKstDayOfWeek, isValidYmd, kstDateTimeToUtc, toHHMM } from '../slots/policy.js';
import { loadEffectiveSlots } from '../slots/effective.js';
import { sanitizeTemplateHtml } from './sanitize-template-html.js';

// 7.1 Branches & Operating Hours
export async function listAdminBranches(db: Db, principal: AdminPrincipal) {
  if (!principal.branchIds.length) return [];
  const branchRows = await db
    .select()
    .from(branches)
    .where(inArray(branches.id, principal.branchIds))
    .orderBy(asc(branches.displayOrder), asc(branches.slug));

  const hoursRows = await db
    .select()
    .from(branchOperatingHours)
    .where(inArray(branchOperatingHours.branchId, principal.branchIds))
    .orderBy(asc(branchOperatingHours.dayOfWeek));

  const hoursMap = new Map<string, typeof hoursRows>();
  for (const h of hoursRows) {
    const arr = hoursMap.get(h.branchId) ?? [];
    arr.push(h);
    hoursMap.set(h.branchId, arr);
  }

  return branchRows.map((b) => ({
    id: b.id,
    slug: b.slug,
    nameI18n: b.nameI18n,
    address: b.address,
    googleMapLink: b.googleMapLink,
    googleMapEmbedUrl: b.googleMapEmbedUrl,
    descriptionI18n: b.descriptionI18n,
    promoTextI18n: b.promoTextI18n,
    isNew: b.isNew,
    displayOrder: b.displayOrder,
    maxPax: b.maxPax,
    bookingMode: b.bookingMode,
    ...(principal.role === 'ADMIN' ? { telegramChatId: b.telegramChatId } : {}),
    operatingHours: (hoursMap.get(b.id) ?? []).map((h) => ({
      dayOfWeek: h.dayOfWeek,
      isClosed: h.isClosed,
      openTime: toHHMM(h.openTime),
      closeTime: toHHMM(h.closeTime),
      breakStartTime: h.breakStartTime ? toHHMM(h.breakStartTime) : null,
      breakEndTime: h.breakEndTime ? toHHMM(h.breakEndTime) : null,
    })),
  }));
}

export async function updateAdminBranch(
  db: Db,
  principal: AdminPrincipal,
  branchId: string,
  body: Record<string, unknown>,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  assertBranchAccess(principal, branchId);
  if ('telegramChatId' in body && principal.role !== 'ADMIN') {
    throw new ForbiddenError('Only ADMIN can modify telegramChatId.');
  }

  const [existing] = await db.select().from(branches).where(eq(branches.id, branchId)).limit(1);
  if (!existing) throw new NotFoundError('Branch not found.');

  const now = clock.now();
  const patch: Record<string, unknown> = { updatedAt: now };
  const allowedKeys = [
    'nameI18n',
    'address',
    'googleMapLink',
    'googleMapEmbedUrl',
    'descriptionI18n',
    'promoTextI18n',
    'isNew',
    'maxPax',
    'bookingMode',
    'telegramChatId',
  ] as const;

  for (const k of allowedKeys) {
    if (body[k] !== undefined) patch[k] = body[k];
  }

  const [updated] = await db.update(branches).set(patch).where(eq(branches.id, branchId)).returning();

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'BRANCH_UPDATE',
    targetType: 'BRANCH',
    targetId: branchId,
    targetSummary: existing.nameI18n.ko,
    changes: patch,
  });

  eventBus.emit({ type: 'SLOT_CHANGED', branchId, occurredAt: now.toISOString() });
  return updated!;
}

// Booking-site branch order (reservation-api.md 7, admin branch/slot API table): the full list in the new order, renumbered 1..n in one transaction.
export async function reorderAdminBranches(db: Db, principal: AdminPrincipal, branchIds: string[], clock: ClockPort) {
  const now = clock.now();
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: branches.id, slug: branches.slug })
      .from(branches)
      .orderBy(asc(branches.displayOrder), asc(branches.slug));
    const known = new Set(rows.map((r) => r.id));
    // A stale list (a branch added or a duplicate) would leave a branch out of the order: reject it.
    if (new Set(branchIds).size !== branchIds.length || branchIds.length !== known.size || !branchIds.every((id) => known.has(id))) {
      throw new ValidationError('branchIds must list every branch exactly once.', { reason: 'BRANCH_LIST_MISMATCH' });
    }
    const slugById = new Map(rows.map((r) => [r.id, r.slug]));
    for (const [i, id] of branchIds.entries()) {
      await tx.update(branches).set({ displayOrder: i + 1, updatedAt: now }).where(eq(branches.id, id));
    }
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'BRANCH_REORDER',
      targetType: 'BRANCH',
      targetId: null,
      targetSummary: `지점 노출 순서 (${branchIds.length}개)`,
      changes: { branchOrder: { before: rows.map((r) => r.slug), after: branchIds.map((id) => slugById.get(id)) } },
    });
  });
  return listAdminBranches(db, principal);
}

export async function replaceOperatingHours(
  db: Db,
  principal: AdminPrincipal,
  branchId: string,
  hours: Array<{
    dayOfWeek: number;
    isClosed: boolean;
    openTime: string;
    closeTime: string;
    breakStartTime?: string | null | undefined;
    breakEndTime?: string | null | undefined;
  }>,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  assertBranchAccess(principal, branchId);
  if (hours.length !== 7) {
    throw new ValidationError('Exactly 7 days (0..6) must be provided.');
  }
  const now = clock.now();
  await db.transaction(async (tx) => {
    for (const h of hours) {
      await tx
        .insert(branchOperatingHours)
        .values({
          branchId,
          dayOfWeek: h.dayOfWeek,
          isClosed: h.isClosed,
          openTime: `${h.openTime}:00`,
          closeTime: `${h.closeTime}:00`,
          breakStartTime: h.breakStartTime ? `${h.breakStartTime}:00` : null,
          breakEndTime: h.breakEndTime ? `${h.breakEndTime}:00` : null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [branchOperatingHours.branchId, branchOperatingHours.dayOfWeek],
          set: {
            isClosed: h.isClosed,
            openTime: `${h.openTime}:00`,
            closeTime: `${h.closeTime}:00`,
            breakStartTime: h.breakStartTime ? `${h.breakStartTime}:00` : null,
            breakEndTime: h.breakEndTime ? `${h.breakEndTime}:00` : null,
            updatedAt: now,
          },
        });
    }
  });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'BRANCH_OPERATING_HOURS_UPDATE',
    targetType: 'BRANCH',
    targetId: branchId,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', branchId, occurredAt: now.toISOString() });
}

// 7.1.1 & 7.2 Slots Defaults & Overrides
export async function getSlotDefaults(db: Db, principal: AdminPrincipal, branchId: string) {
  assertBranchAccess(principal, branchId);
  const rows = await db
    .select()
    .from(slotDefaults)
    .where(eq(slotDefaults.branchId, branchId))
    .orderBy(asc(slotDefaults.slotTime));
  return rows.map((r) => ({ slotTime: toHHMM(r.slotTime), capacity: r.capacity }));
}

export async function replaceSlotDefaults(
  db: Db,
  principal: AdminPrincipal,
  branchId: string,
  slots: Array<{ slotTime: string; capacity: number }>,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  assertBranchAccess(principal, branchId);
  for (const s of slots) {
    const mins = Number(s.slotTime.split(':')[1]);
    if (mins % 10 !== 0) {
      throw new ValidationError(`Slot time must be in 10-minute increments: ${s.slotTime}`);
    }
  }
  if (new Set(slots.map((s) => s.slotTime)).size !== slots.length) {
    throw new ValidationError('Duplicate slot time');
  }
  const now = clock.now();
  const times = slots.map((s) => `${s.slotTime}:00`);
  await db.transaction(async (tx) => {
    // Upsert kept slots: deleting a default row cascades its date overrides, so only removed slots are deleted.
    await tx
      .delete(slotDefaults)
      .where(and(eq(slotDefaults.branchId, branchId), times.length ? notInArray(slotDefaults.slotTime, times) : undefined));
    if (slots.length) {
      await tx
        .insert(slotDefaults)
        .values(slots.map((s, i) => ({ branchId, slotTime: times[i]!, capacity: s.capacity, updatedAt: now })))
        .onConflictDoUpdate({
          target: [slotDefaults.branchId, slotDefaults.slotTime],
          set: { capacity: sql`excluded.capacity`, updatedAt: now },
        });
    }
  });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'SLOT_DEFAULT_UPSERT',
    targetType: 'SLOT_DEFAULT',
    targetId: branchId,
    details: `count=${slots.length}`,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', branchId, occurredAt: now.toISOString() });
}

export async function getSlotOverrides(
  db: Db,
  principal: AdminPrincipal,
  branchId: string,
  dateFrom: string,
  dateTo: string,
) {
  assertBranchAccess(principal, branchId);
  const rows = await db
    .select()
    .from(slotOverrides)
    .where(
      and(
        eq(slotOverrides.branchId, branchId),
        gte(slotOverrides.overrideDate, dateFrom),
        lte(slotOverrides.overrideDate, dateTo),
      ),
    )
    .orderBy(asc(slotOverrides.overrideDate), asc(slotOverrides.slotTime));
  return rows.map((r) => ({
    branchId: r.branchId,
    overrideDate: r.overrideDate,
    slotTime: toHHMM(r.slotTime),
    capacity: r.capacity,
    reason: r.reason,
  }));
}

export async function patchSlotOverrides(
  db: Db,
  principal: AdminPrincipal,
  input: {
    branchId: string;
    dates: string[];
    slotTimes: string[];
    capacity: number | null;
    reason?: string;
  },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  assertBranchAccess(principal, input.branchId);
  const now = clock.now();
  await db.transaction(async (tx) => {
    for (const d of input.dates) {
      for (const st of input.slotTimes) {
        const slotSec = `${st}:00`;
        if (input.capacity === null) {
          await tx
            .delete(slotOverrides)
            .where(
              and(
                eq(slotOverrides.branchId, input.branchId),
                eq(slotOverrides.overrideDate, d),
                eq(slotOverrides.slotTime, slotSec),
              ),
            );
        } else {
          await tx
            .insert(slotOverrides)
            .values({
              branchId: input.branchId,
              overrideDate: d,
              slotTime: slotSec,
              capacity: input.capacity,
              reason: input.reason ?? null,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [slotOverrides.branchId, slotOverrides.overrideDate, slotOverrides.slotTime],
              set: {
                capacity: input.capacity,
                reason: input.reason ?? null,
                updatedAt: now,
              },
            });
        }
      }
    }
  });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'SLOT_OVERRIDE_UPSERT',
    targetType: 'SLOT_OVERRIDE',
    targetId: input.branchId,
    details: `dates=${input.dates.length} slots=${input.slotTimes.length} cap=${input.capacity ?? 'RESET'}`,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', branchId: input.branchId, occurredAt: now.toISOString() });
}

// 7.4 Public Holidays
export async function listHolidays(db: Db, year?: number) {
  const conds = year
    ? [
        gte(publicHolidays.holidayDate, `${year}-01-01`),
        lte(publicHolidays.holidayDate, `${year}-12-31`),
      ]
    : [];
  const rows = await db
    .select()
    .from(publicHolidays)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(publicHolidays.holidayDate));
  return rows.map((r) => ({
    holidayDate: r.holidayDate,
    name: r.name,
    source: r.source,
    isActive: r.isActive,
    adminOverride: r.adminOverride,
  }));
}

export async function createManualHoliday(
  db: Db,
  principal: AdminPrincipal,
  input: { holidayDate: string; name: string },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const now = clock.now();
  await db
    .insert(publicHolidays)
    .values({
      holidayDate: input.holidayDate,
      name: input.name.trim(),
      source: 'MANUAL',
      isActive: true,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: publicHolidays.holidayDate,
      set: { name: input.name.trim(), source: 'MANUAL', isActive: true, updatedAt: now },
    });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'HOLIDAY_UPSERT',
    targetType: 'HOLIDAY',
    targetId: input.holidayDate,
    targetSummary: input.name,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: now.toISOString() });
}

export async function updateHoliday(
  db: Db,
  principal: AdminPrincipal,
  holidayDate: string,
  patch: { name?: string; isActive?: boolean },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const [existing] = await db
    .select()
    .from(publicHolidays)
    .where(eq(publicHolidays.holidayDate, holidayDate))
    .limit(1);
  if (!existing) throw new NotFoundError('Holiday not found.');
  if (patch.name && existing.source !== 'MANUAL') {
    throw new ValidationError('Cannot rename API-synced holiday; toggle isActive instead.');
  }
  const now = clock.now();
  await db
    .update(publicHolidays)
    .set({
      ...(patch.name ? { name: patch.name.trim() } : {}),
      ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      ...(patch.isActive !== undefined && existing.source === 'API' ? { adminOverride: true } : {}),
      updatedAt: now,
    })
    .where(eq(publicHolidays.holidayDate, holidayDate));
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'HOLIDAY_UPSERT',
    targetType: 'HOLIDAY',
    targetId: holidayDate,
    targetSummary: existing.name,
    changes: patch,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: now.toISOString() });
}

export async function deleteManualHoliday(
  db: Db,
  principal: AdminPrincipal,
  holidayDate: string,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const [existing] = await db
    .select()
    .from(publicHolidays)
    .where(eq(publicHolidays.holidayDate, holidayDate))
    .limit(1);
  if (!existing) throw new NotFoundError('Holiday not found.');
  if (existing.source !== 'MANUAL') {
    throw new ValidationError('Only MANUAL holidays can be deleted.');
  }
  await db.delete(publicHolidays).where(eq(publicHolidays.holidayDate, holidayDate));
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'HOLIDAY_DELETE',
    targetType: 'HOLIDAY',
    targetId: holidayDate,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: clock.now().toISOString() });
}

export async function syncPublicHolidaysFromApi(
  db: Db,
  serviceKey: string | undefined,
  year: number,
  clock: ClockPort,
  eventBus: AppEventBus,
  principal?: AdminPrincipal,
): Promise<{ syncedCount: number; deactivatedCount: number }> {
  if (!serviceKey) {
    throw new ValidationError('DATA_GO_KR_SERVICE_KEY is not configured.');
  }
  type HolidayItem = { locdate: number; dateName: string; isHoliday: string };
  const items: HolidayItem[] = [];
  // reservation-api.md 7.4: provider failures surface as 502 HOLIDAY_SYNC_FAILED (rows untouched).
  const syncFailed = (msg: string) => new DomainError(502, 'HOLIDAY_SYNC_FAILED', `Holiday sync failed: ${msg}`);
  for (let pageNo = 1; ; pageNo++) {
    const url = `https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo?solYear=${year}&numOfRows=100&pageNo=${pageNo}&_type=json&ServiceKey=${encodeURIComponent(serviceKey)}`;
    const res = await fetch(url).catch((err: unknown) => {
      throw syncFailed(err instanceof Error ? err.message : String(err));
    });
    if (!res.ok) throw syncFailed(`Holiday API returned ${res.status}`);
    const data = (await res.json().catch(() => null)) as {
      response?: {
        header?: { resultCode?: string; resultMsg?: string };
        body?: { totalCount?: number; items?: { item?: HolidayItem[] | HolidayItem } | '' };
      };
    } | null;
    // Anything but a "00" result must fail before the deactivation pass below wipes the year.
    const header = data?.response?.header;
    if (header?.resultCode !== '00') {
      throw syncFailed(`Holiday API error: ${header?.resultCode ?? 'invalid response'} ${header?.resultMsg ?? ''}`.trim());
    }
    const body = data!.response!.body;
    const rawItem = body?.items ? body.items.item : undefined;
    const page = Array.isArray(rawItem) ? rawItem : rawItem ? [rawItem] : [];
    items.push(...page);
    if (!page.length || items.length >= (body?.totalCount ?? 0)) break;
  }
  const holidays = items.filter((i) => i.isHoliday === 'Y');

  const now = clock.now();
  let syncedCount = 0;
  let deactivatedCount = 0;
  await db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(publicHolidays)
      .where(
        and(
          gte(publicHolidays.holidayDate, `${year}-01-01`),
          lte(publicHolidays.holidayDate, `${year}-12-31`),
        ),
      );
    const byDate = new Map(existingRows.map((r) => [r.holidayDate, r]));
    const seen = new Set<string>();
    for (const h of holidays) {
      const d = String(h.locdate);
      const ymd = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
      seen.add(ymd);
      const existing = byDate.get(ymd);
      if (existing?.source === 'MANUAL') continue;
      await tx
        .insert(publicHolidays)
        .values({ holidayDate: ymd, name: h.dateName, source: 'API', isActive: true, updatedAt: now })
        .onConflictDoUpdate({
          target: publicHolidays.holidayDate,
          // Admin overrides keep their is_active; otherwise a holiday back in the source is re-activated.
          set: { name: h.dateName, ...(existing?.adminOverride ? {} : { isActive: true }), updatedAt: now },
        });
      syncedCount += 1;
    }
    // API rows that disappeared from the source are deactivated (never deleted), unless an admin overrode them.
    for (const r of existingRows) {
      if (r.source !== 'API' || r.adminOverride || !r.isActive || seen.has(r.holidayDate)) continue;
      await tx
        .update(publicHolidays)
        .set({ isActive: false, updatedAt: now })
        .where(eq(publicHolidays.holidayDate, r.holidayDate));
      deactivatedCount += 1;
    }
  });

  await writeActivityLog(db, {
    actorType: principal ? 'ADMIN' : 'SYSTEM',
    actorId: principal?.id ?? null,
    actorEmail: principal?.email ?? null,
    actorName: principal?.name ?? null,
    action: 'HOLIDAY_SYNC',
    targetType: 'HOLIDAY',
    targetId: String(year),
    details: `synced=${syncedCount} deactivated=${deactivatedCount}`,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: now.toISOString() });
  return { syncedCount, deactivatedCount };
}

// 8.1 Mail Templates
/**
 * Editor preview: renders a draft exactly like a manual template send (same variable escaping and brand
 * layout) with sample guest data and real branch info (the first two branches by display order: base / alt).
 */
export async function previewMailTemplate(
  db: Db,
  clock: ClockPort,
  bookingOrigin: string,
  draft: { subject: string; bodyHtml: string; systemCode?: SystemEmailTemplateCode | undefined },
) {
  const [base, alt] = await db
    .select()
    .from(branches)
    .orderBy(asc(branches.displayOrder), asc(branches.slug))
    .limit(2);
  const visit = addDaysYmd(formatKstDate(clock.now()), 7);
  // Sample links must be https: mail rendering drops non-https URLs, which would hide [[manage_button]] in local previews.
  const origin = bookingOrigin.startsWith('https://') ? bookingOrigin.replace(/\/$/, '') : 'https://booking.example.com';
  const ctx: TemplateContext = {
    customerName: 'Jane Doe',
    pax: 4,
    reservationCode: 'WBJ-SAMPLE',
    reservationDate: formatDateEn(visit),
    reservationTime: '6:30 PM',
    branchNameEn: base?.nameI18n.en ?? 'Wangbijib',
    branchNameKo: base?.nameI18n.ko ?? '왕비집',
    branchAddress: base?.address ?? '',
    branchGoogleLink: base?.googleMapLink ?? '',
    promo: base?.promoTextI18n?.en ?? null,
    depositAmountUsd: 100,
    depositStatus: 'AUTHORIZED',
    manageUrl: `${origin}/manage/sample`,
    logoUrl: brandLogoUrl(),
    bookingUrl: origin,
    notes: 'Window seat, please.',
    altBranchNameEn: alt?.nameI18n.en ?? null,
    altBranchAddress: alt?.address ?? null,
    altBranchGoogleLink: alt?.googleMapLink ?? null,
    customNote: '(직원 추가 메모 예시)',
  };
  const subjectDraft = draft.subject;
  const bodyDraft = sanitizeTemplateHtml(draft.bodyHtml); // same strip as save
  const signatureHtml = await signatureFor(db, bodyDraft);
  if (draft.systemCode) {
    // Sample a partial charge, the automatic cancel and a date+pax change so [[deposit_notice]] / [[cancel_reason]] /
    // [[change_summary]] show.
    return renderSystemEmail(
      draft.systemCode,
      {
        ...ctx,
        changes: [
          { label: 'Date & Time', before: `${formatDateEn(addDaysYmd(visit, -1))} · 6:30 PM`, after: `${ctx.reservationDate} · 6:30 PM` },
          { label: 'Guests', before: '2', after: String(ctx.pax) },
        ],
        cancelReason: 'DEPOSIT_AUTH_FAILED',
        penaltyRate: 50,
        penaltyAmountUsd: 50,
        releaseAmountUsd: 50,
      },
      { subject: subjectDraft, bodyHtml: bodyDraft, signatureHtml },
    );
  }
  const subject = renderVariables(subjectDraft, ctx, false);
  const body = renderVariables(bodyDraft, ctx, true, '', signatureHtml);
  return { subject, html: wrapBrandEmailHtml(subject, body, ctx.logoUrl) };
}

// 8.1.1 System (automatic) mail templates: mail_templates rows with system_code; edit only, never deleted.
export async function listSystemMailTemplates(db: Db) {
  const rows = await db.select().from(mailTemplates).where(isNotNull(mailTemplates.systemCode));
  const byCode = new Map(rows.map((r) => [r.systemCode, r]));
  return (Object.keys(SYSTEM_MAIL_TEMPLATES) as SystemEmailTemplateCode[])
    .filter((code) => byCode.has(code))
    .map((code) => systemTemplateView(code, byCode.get(code)!));
}

function systemTemplateView(code: SystemEmailTemplateCode, row: typeof mailTemplates.$inferSelect) {
  const def = SYSTEM_MAIL_TEMPLATES[code];
  return {
    code,
    id: row.id,
    name: def.name,
    description: def.description,
    subject: row.subject,
    bodyHtml: row.bodyHtml,
    isActive: row.isActive,
    updatedAt: row.updatedAt.toISOString(),
    variables: def.variables,
  };
}

export async function updateSystemMailTemplate(
  db: Db,
  principal: AdminPrincipal,
  code: SystemEmailTemplateCode,
  input: { subject: string; bodyHtml: string; isActive?: boolean | undefined },
  clock: ClockPort,
) {
  const [row] = await db
    .update(mailTemplates)
    .set({
      subject: input.subject.trim(),
      bodyHtml: sanitizeTemplateHtml(input.bodyHtml),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      updatedAt: clock.now(),
    })
    .where(eq(mailTemplates.systemCode, code))
    .returning();
  if (!row) throw new NotFoundError('Mail template not found.');
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'SYSTEM_MAIL_TEMPLATE_UPDATE',
    targetType: 'MAIL_TEMPLATE',
    targetId: row.id,
    targetSummary: `자동 메일 · ${SYSTEM_MAIL_TEMPLATES[code].name}`,
    ...(input.isActive !== undefined ? { details: input.isActive ? 'Automatic sending: on' : 'Automatic sending: off' } : {}),
  });
  return systemTemplateView(code, row);
}

// Shared mail signature ([[signature]] in any template body). Same allowlist as template bodies.
export async function updateMailSignature(db: Db, principal: AdminPrincipal, bodyHtml: string, clock: ClockPort) {
  const clean = sanitizeTemplateHtml(bodyHtml);
  const now = clock.now();
  await db
    .insert(mailSignature)
    .values({ id: true, bodyHtml: clean, updatedAt: now })
    .onConflictDoUpdate({ target: mailSignature.id, set: { bodyHtml: clean, updatedAt: now } });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'MAIL_SIGNATURE_UPDATE',
    targetType: 'MAIL_SIGNATURE',
    targetId: 'default',
    targetSummary: '메일 서명',
  });
  return getMailSignature(db);
}

export async function listMailTemplates(db: Db) {
  const rows = await db.select().from(mailTemplates).where(isNull(mailTemplates.systemCode)).orderBy(asc(mailTemplates.name));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    subject: r.subject,
    bodyHtml: r.bodyHtml,
    requiresAltBranch: r.requiresAltBranch,
    isActive: r.isActive,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function createMailTemplate(
  db: Db,
  principal: AdminPrincipal,
  input: {
    name: string;
    subject: string;
    bodyHtml: string;
    requiresAltBranch: boolean;
    isActive?: boolean | undefined;
  },
) {
  const [row] = await db
    .insert(mailTemplates)
    .values({
      name: input.name.trim(),
      subject: input.subject.trim(),
      bodyHtml: sanitizeTemplateHtml(input.bodyHtml),
      requiresAltBranch: input.requiresAltBranch,
      isActive: input.isActive ?? true,
    })
    .returning();
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'MAIL_TEMPLATE_CREATE',
    targetType: 'MAIL_TEMPLATE',
    targetId: row!.id,
    targetSummary: row!.name,
  });
  return { ...row!, updatedAt: row!.updatedAt.toISOString() };
}

export async function updateMailTemplate(
  db: Db,
  principal: AdminPrincipal,
  id: string,
  patch: {
    name?: string;
    subject?: string;
    bodyHtml?: string;
    requiresAltBranch?: boolean;
    isActive?: boolean;
  },
  clock: ClockPort,
) {
  const [row] = await db
    .update(mailTemplates)
    .set({
      ...(patch.name ? { name: patch.name.trim() } : {}),
      ...(patch.subject ? { subject: patch.subject.trim() } : {}),
      ...(patch.bodyHtml !== undefined ? { bodyHtml: sanitizeTemplateHtml(patch.bodyHtml) } : {}),
      ...(patch.requiresAltBranch !== undefined
        ? { requiresAltBranch: patch.requiresAltBranch }
        : {}),
      ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      updatedAt: clock.now(),
    })
    .where(and(eq(mailTemplates.id, id), isNull(mailTemplates.systemCode))) // automatic mails: system-mail-templates API
    .returning();
  if (!row) throw new NotFoundError('Mail template not found.');
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'MAIL_TEMPLATE_UPDATE',
    targetType: 'MAIL_TEMPLATE',
    targetId: id,
    targetSummary: row.name,
  });
  return { ...row, updatedAt: row.updatedAt.toISOString() };
}

export async function deleteMailTemplate(db: Db, principal: AdminPrincipal, id: string) {
  const [row] = await db
    .delete(mailTemplates)
    .where(and(eq(mailTemplates.id, id), isNull(mailTemplates.systemCode))) // automatic mails are never deleted
    .returning();
  if (!row) throw new NotFoundError('Mail template not found.');
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'MAIL_TEMPLATE_DELETE',
    targetType: 'MAIL_TEMPLATE',
    targetId: id,
    targetSummary: row.name,
  });
}

// 8.5 Telegram Channels
export async function listTelegramChannels(db: Db) {
  const rows = await db.select().from(telegramChannels).orderBy(asc(telegramChannels.code));
  return rows.map((r) => ({
    code: r.code,
    chatId: r.chatId,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function updateTelegramChannel(
  db: Db,
  principal: AdminPrincipal,
  code: 'HQ' | 'ALERT',
  chatId: string | null,
  clock: ClockPort,
) {
  const now = clock.now();
  const [row] = await db
    .insert(telegramChannels)
    .values({ code, chatId, updatedBy: principal.id, updatedAt: now })
    .onConflictDoUpdate({
      target: telegramChannels.code,
      set: { chatId, updatedBy: principal.id, updatedAt: now },
    })
    .returning();
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'TELEGRAM_CHANNEL_UPDATE',
    targetType: 'TELEGRAM',
    targetId: code,
  });
  return { code: row!.code, chatId: row!.chatId, updatedAt: row!.updatedAt.toISOString() };
}

// 8.3 Users & Approvals (security-rbac-and-privacy-policy.md 1.2-1.3)
export async function listAdminUsers(db: Db, query: { approvalStatus?: ApprovalStatus } = {}) {
  const users = await db
    .select()
    .from(adminUsers)
    .where(query.approvalStatus ? eq(adminUsers.approvalStatus, query.approvalStatus) : undefined)
    .orderBy(desc(adminUsers.createdAt));
  const perms = await db.select().from(userBranchPermissions);
  const permMap = new Map<string, string[]>();
  for (const p of perms) {
    const arr = permMap.get(p.userId) ?? [];
    arr.push(p.branchId);
    permMap.set(p.userId, arr);
  }
  return users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    isSuperAdmin: u.isSuperAdmin,
    approvalStatus: u.approvalStatus,
    approvedBy: u.approvedBy,
    approvedAt: u.approvedAt?.toISOString() ?? null,
    rejectedReason: u.rejectedReason,
    rejectedAt: u.rejectedAt?.toISOString() ?? null,
    branchIds: permMap.get(u.id) ?? [],
    createdAt: u.createdAt.toISOString(),
    updatedAt: u.updatedAt.toISOString(),
  }));
}

type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

// `allBranches` grants every branch that exists now (new branches are not added automatically).
async function resolvePermissionBranchIds(tx: DbTx, branchIds: string[] | undefined, allBranches?: boolean) {
  if (allBranches) return (await tx.select({ id: branches.id }).from(branches)).map((b) => b.id);
  if (!branchIds) return null;
  const ids = [...new Set(branchIds)];
  if (!ids.length) return ids;
  const found = new Set(
    (await tx.select({ id: branches.id }).from(branches).where(inArray(branches.id, ids))).map((b) => b.id),
  );
  const unknown = ids.filter((id) => !found.has(id));
  if (unknown.length) {
    throw new ValidationError('Unknown branch id(s).', { field: 'branchIds', unknownBranchIds: unknown });
  }
  return ids;
}

async function getAdminUserView(db: Db, userId: string) {
  return (await listAdminUsers(db)).find((u) => u.id === userId)!;
}

export async function createAdminUser(
  db: Db,
  principal: AdminPrincipal,
  input: { email: string; name: string; role: AdminRole; branchIds: string[]; allBranches?: boolean },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const email = input.email.trim().toLowerCase();
  const now = clock.now();
  const user = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(adminUsers)
      .values({
        email,
        name: input.name.trim(),
        role: input.role,
        approvalStatus: 'APPROVED',
        approvedBy: principal.id,
        approvedAt: now,
      })
      .onConflictDoNothing({ target: adminUsers.email })
      .returning();
    if (!row) {
      throw new ConflictError('CONFLICT', 'An admin user with this email already exists.', {
        reason: 'EMAIL_ALREADY_REGISTERED',
      });
    }
    const branchIds = (await resolvePermissionBranchIds(tx, input.branchIds, input.allBranches))!;
    if (branchIds.length) {
      await tx
        .insert(userBranchPermissions)
        .values(branchIds.map((branchId) => ({ userId: row.id, branchId })));
    }
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'USER_CREATE',
      targetType: 'ADMIN_USER',
      targetId: row.id,
      targetSummary: `${row.name} (${email})`,
      changes: { role: input.role, branchIds, approvalStatus: 'APPROVED' },
    });
    return row;
  });
  eventBus.emit({ type: 'USER_APPROVAL_CHANGED', occurredAt: now.toISOString() });
  return getAdminUserView(db, user.id);
}

// Allowed approval_status transitions → audit action (security-rbac-and-privacy-policy.md 1.2 table).
const USER_TRANSITIONS: Record<string, string> = {
  'PENDING->APPROVED': 'USER_APPROVE',
  'PENDING->REJECTED': 'USER_REJECT',
  'APPROVED->DISABLED': 'USER_DISABLE',
  'DISABLED->APPROVED': 'USER_UPDATE',
  'REJECTED->PENDING': 'USER_REOPEN',
  'REJECTED->APPROVED': 'USER_APPROVE',
};

export interface AdminUserChange {
  approvalStatus?: ApprovalStatus;
  role?: AdminRole;
  /** Super admin flag; requires role ADMIN and a super admin actor. */
  isSuperAdmin?: boolean;
  branchIds?: string[];
  /** Grants every currently existing branch (overrides `branchIds`). */
  allBranches?: boolean;
  reason?: string | null;
  /** Restricts the source state (e.g. the approve endpoint accepts PENDING/REJECTED only). */
  allowedFrom?: ApprovalStatus[];
  /** Transitions (`FROM->TO`) that require a non-empty reason. */
  reasonRequiredFor?: string[];
}

export async function changeAdminUser(
  db: Db,
  principal: AdminPrincipal,
  userId: string,
  change: AdminUserChange,
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const now = clock.now();
  const reason = change.reason?.trim() || null;

  await db.transaction(async (tx) => {
    const [target] = await tx
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.id, userId))
      .limit(1)
      .for('update');
    if (!target) throw new NotFoundError('Admin user not found.');

    const from = target.approvalStatus;
    const to = change.approvalStatus;
    const transition = to ? `${from}->${to}` : null;
    const transitionAction = transition ? USER_TRANSITIONS[transition] : undefined;
    if (transition && (!transitionAction || (change.allowedFrom && !change.allowedFrom.includes(from)))) {
      throw new ConflictError('CONFLICT', `Invalid account state transition: ${transition}.`, {
        reason: 'INVALID_ACCOUNT_STATE',
        from,
        to,
      });
    }
    if (transition && change.reasonRequiredFor?.includes(transition) && !reason) {
      throw new ValidationError('reason is required for this transition.', { field: 'reason' });
    }

    const newRole = change.role ?? target.role;
    const newStatus = to ?? from;
    const roleChanged = newRole !== target.role;
    if (change.isSuperAdmin && newRole !== 'ADMIN') {
      throw new ValidationError('Super admin requires role ADMIN.', { field: 'isSuperAdmin' });
    }
    // Leaving ADMIN or the active state drops the flag (DB check: super admin is always ADMIN).
    const newSuper = newRole === 'ADMIN' && newStatus === 'APPROVED' && (change.isSuperAdmin ?? target.isSuperAdmin);
    const superChanged = newSuper !== target.isSuperAdmin;
    // Granting/revoking super admin, or changing a super admin at all, is for super admins only.
    if ((superChanged || target.isSuperAdmin) && !principal.isSuperAdmin) {
      throw new ForbiddenError('Only a super admin can change super admin accounts.', 'FORBIDDEN_SUPER_ADMIN_ONLY');
    }
    if (target.isSuperAdmin && !newSuper) {
      const supers = await tx
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(and(eq(adminUsers.isSuperAdmin, true), eq(adminUsers.approvalStatus, 'APPROVED')))
        .for('update');
      if (supers.length <= 1) {
        throw new ConflictError('LAST_SUPER_ADMIN_PROTECTED', 'Cannot remove the last active super admin.');
      }
    }

    const nextBranchIds = await resolvePermissionBranchIds(tx, change.branchIds, change.allBranches);
    let branchesChanged = false;
    let beforeBranchIds: string[] = [];
    if (nextBranchIds) {
      const current = await tx
        .select({ branchId: userBranchPermissions.branchId })
        .from(userBranchPermissions)
        .where(eq(userBranchPermissions.userId, userId));
      beforeBranchIds = current.map((c) => c.branchId).sort();
      const before = new Set(beforeBranchIds);
      branchesChanged =
        before.size !== nextBranchIds.length || nextBranchIds.some((id) => !before.has(id));
    }

    // Last APPROVED ADMIN protection — lock every active ADMIN row so concurrent demotions serialize.
    if (target.role === 'ADMIN' && from === 'APPROVED' && (newRole !== 'ADMIN' || newStatus !== 'APPROVED')) {
      const admins = await tx
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(and(eq(adminUsers.role, 'ADMIN'), eq(adminUsers.approvalStatus, 'APPROVED')))
        .for('update');
      if (admins.length <= 1) {
        throw new ConflictError('LAST_ADMIN_PROTECTED', 'Cannot demote or disable the last active ADMIN.');
      }
    }

    await tx
      .update(adminUsers)
      .set({
        ...(roleChanged ? { role: newRole } : {}),
        ...(superChanged ? { isSuperAdmin: newSuper } : {}),
        ...(to ? { approvalStatus: to } : {}),
        ...(to === 'APPROVED' && from !== 'DISABLED' ? { approvedBy: principal.id, approvedAt: now } : {}),
        ...(to === 'APPROVED' || to === 'PENDING' ? { rejectedReason: null, rejectedAt: null } : {}),
        ...(to === 'REJECTED'
          ? { approvedBy: principal.id, rejectedReason: reason ?? '관리자 거절', rejectedAt: now }
          : {}),
        updatedAt: now,
      })
      .where(eq(adminUsers.id, userId));

    if (nextBranchIds && branchesChanged) {
      await tx.delete(userBranchPermissions).where(eq(userBranchPermissions.userId, userId));
      if (nextBranchIds.length) {
        await tx
          .insert(userBranchPermissions)
          .values(nextBranchIds.map((branchId) => ({ userId, branchId })));
      }
    }

    // §1.3: role/branch change or DISABLED/REJECTED revokes every active session in the same tx.
    if (roleChanged || branchesChanged || to === 'DISABLED' || to === 'REJECTED') {
      await tx
        .update(adminSessions)
        .set({ revokedAt: now })
        .where(and(eq(adminSessions.userId, userId), isNull(adminSessions.revokedAt)));
    }

    const changes: Record<string, unknown> = {};
    if (to) changes.approvalStatus = { before: from, after: to };
    if (roleChanged) changes.role = { before: target.role, after: newRole };
    if (superChanged) changes.isSuperAdmin = { before: target.isSuperAdmin, after: newSuper };
    if (branchesChanged) changes.branchIds = { before: beforeBranchIds, after: [...nextBranchIds!].sort() };

    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: transitionAction ?? 'USER_UPDATE',
      targetType: 'ADMIN_USER',
      targetId: userId,
      targetSummary: `${target.name} (${target.email ?? 'no-email'})`,
      changes,
      details: reason ?? (to === 'REJECTED' ? '관리자 거절' : null),
    });
  });

  eventBus.emit({ type: 'USER_APPROVAL_CHANGED', occurredAt: now.toISOString() });
  return getAdminUserView(db, userId);
}

// 시스템알림 for an approve/reject decision, same format as USER_SIGNUP_PENDING (notification-and-template-policy.md).
export async function alertAdminUserDecision(
  db: Db,
  outbox: OutboxDeps | undefined,
  user: Awaited<ReturnType<typeof getAdminUserView>>,
  actor: AdminPrincipal,
): Promise<void> {
  if (!outbox) return;
  const approved = user.approvalStatus === 'APPROVED';
  const branchNames = user.role === 'ADMIN' || !user.branchIds.length
    ? []
    : (await db.select({ name: branches.nameI18n }).from(branches).where(inArray(branches.id, user.branchIds))).map((b) => b.name.ko);
  const lines = [
    approved ? '[어드민] 가입 신청 - 승인' : '[어드민] 가입 신청 - 거절',
    `이름: ${user.name}`,
    `이메일: ${user.email ?? '(미확인)'}`,
    ...(approved ? [`역할: ${user.role}`, `지점: ${user.role === 'ADMIN' ? '전체' : branchNames.join(', ') || '-'}`] : [`사유: ${user.rejectedReason ?? '-'}`]),
    `처리자: ${actor.name}${actor.email ? ` (${actor.email})` : ''}`,
  ];
  await sendSystemAlertTelegram(
    outbox,
    approved ? 'USER_APPROVED' : 'USER_REJECTED',
    lines.map(escapeHtml).join('\n'),
    'HTML',
  );
}

// 8.4 Activity Logs
export async function listActivityLogs(
  db: Db,
  query: {
    action?: string;
    actorType?: ActorType;
    actorId?: string;
    targetType?: string;
    targetId?: string;
    status?: 'SUCCESS' | 'FAILURE';
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    page: number;
    pageSize: number;
  },
) {
  const conds: SQL[] = [];
  if (query.action) conds.push(eq(activityLogs.action, query.action));
  if (query.actorType) conds.push(eq(activityLogs.actorType, query.actorType));
  if (query.actorId) conds.push(eq(activityLogs.actorId, query.actorId));
  if (query.targetType) conds.push(eq(activityLogs.targetType, query.targetType));
  if (query.targetId) conds.push(eq(activityLogs.targetId, query.targetId));
  if (query.status) conds.push(eq(activityLogs.status, query.status));
  // dateFrom/dateTo are inclusive KST calendar dates.
  if (query.dateFrom) conds.push(gte(activityLogs.createdAt, kstDateTimeToUtc(query.dateFrom, '00:00')));
  if (query.dateTo) {
    conds.push(lt(activityLogs.createdAt, kstDateTimeToUtc(addDaysYmd(query.dateTo, 1), '00:00')));
  }
  if (query.search) {
    const pattern = `%${query.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conds.push(
      or(
        ilike(activityLogs.actorEmail, pattern),
        ilike(activityLogs.actorName, pattern),
        ilike(activityLogs.targetSummary, pattern),
        ilike(activityLogs.targetId, pattern),
        ilike(activityLogs.details, pattern),
      )!,
    );
  }
  const where = conds.length ? and(...conds) : undefined;

  const [{ total }] = (await db
    .select({ total: sql<number>`count(*)::int` })
    .from(activityLogs)
    .where(where)) as [{ total: number }];

  const rows = await db
    .select()
    .from(activityLogs)
    .where(where)
    .orderBy(desc(activityLogs.createdAt))
    .limit(query.pageSize)
    .offset((query.page - 1) * query.pageSize);

  return {
    data: rows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      actorType: r.actorType,
      actorId: r.actorId,
      actorEmail: r.actorEmail,
      actorName: r.actorName,
      ip: r.ip,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      targetSummary: r.targetSummary,
      changesJson: r.changesJson,
      details: r.details,
      status: r.status,
    })),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}


function diffDaysInclusive(dateFrom: string, dateTo: string): number {
  const ms = new Date(`${dateTo}T00:00:00Z`).getTime() - new Date(`${dateFrom}T00:00:00Z`).getTime();
  return Math.round(ms / 86_400_000) + 1;
}

export function assertDateRange(dateFrom: string, dateTo: string, maxDays: number): void {
  if (!isValidYmd(dateFrom) || !isValidYmd(dateTo)) {
    throw new ValidationError('Invalid date.', { field: 'dateFrom' });
  }
  const span = diffDaysInclusive(dateFrom, dateTo);
  if (span < 1 || span > maxDays) {
    throw new ValidationError(`Date range must be between 1 and ${maxDays} days.`, {
      field: 'dateTo',
      maxDays,
    });
  }
}


export async function getEffectiveSlots(
  db: Db,
  principal: AdminPrincipal,
  query: { branchIds?: string; branchId?: string; dateFrom: string; dateTo: string },
  clock: ClockPort,
) {
  assertDateRange(query.dateFrom, query.dateTo, 42);
  const allowed = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
  return loadEffectiveSlots(db, allowed, query.dateFrom, query.dateTo, clock.now());
}

// 8.2 Bounced / failed emails (notification-and-template-policy.md 5.1-5.2)
export async function listBouncedEmails(
  db: Db,
  principal: AdminPrincipal,
  query: { branchIds?: string; branchId?: string; resolved: boolean },
) {
  const allowed = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);
  if (!allowed.length) return [];

  // shortcut: newest 500 reservations with a failed email; add paging if the list ever grows past that.
  const resRows = await db
    .select({ reservation: reservations, branchNameI18n: branches.nameI18n })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        inArray(reservations.branchId, allowed),
        inArray(reservations.status, [...STAFF_VISIBLE_STATUSES]),
        sql`EXISTS (SELECT 1 FROM email_logs el WHERE el.reservation_id = ${reservations.id} AND el.status IN ('BOUNCED','FAILED'))`,
      ),
    )
    .orderBy(desc(reservations.reservedDate), desc(reservations.slotTime))
    .limit(500);
  if (!resRows.length) return [];

  const logs = await db
    .select()
    .from(emailLogs)
    .where(inArray(emailLogs.reservationId, resRows.map((r) => r.reservation.id)))
    .orderBy(desc(emailLogs.createdAt));

  const out = [];
  for (const { reservation: r, branchNameI18n } of resRows) {
    const rLogs = logs.filter((l) => l.reservationId === r.id);
    const current = r.guestEmail.trim().toLowerCase();
    const latestCurrent = rLogs.find((l) => l.recipientEmail.trim().toLowerCase() === current);
    const derived = deriveEmailBounceStatus(r.guestEmail, rLogs);
    // Unresolved: the latest mail to the current address bounced or failed. Resolved: corrected address.
    const status =
      latestCurrent?.status === 'BOUNCED' || latestCurrent?.status === 'FAILED'
        ? latestCurrent.status
        : derived === 'CORRECTED'
          ? 'CORRECTED'
          : null;
    if (!status || (status === 'CORRECTED') !== query.resolved) continue;
    const failed = rLogs.find((l) => l.status === 'BOUNCED' || l.status === 'FAILED')!;
    out.push({
      reservationId: r.id,
      reservationCode: r.reservationCode,
      branchId: r.branchId,
      branchNameKo: branchNameI18n.ko ?? branchNameI18n.en,
      reservedDate: r.reservedDate,
      slotTime: toHHMM(r.slotTime),
      reservationStatus: r.status,
      guestName: r.guestName,
      guestEmail: r.guestEmail,
      emailBounceStatus: status,
      failedRecipientEmail: failed.recipientEmail,
      errorMessage: failed.errorMessage,
      failedAt: (failed.bouncedAt ?? failed.createdAt).toISOString(),
      suggestedEmail: status === 'CORRECTED' ? null : suggestEmailCorrection(r.guestEmail),
    });
  }
  return out;
}

// 7 Branch creation: default 7-day hours + 10-minute slot_defaults (capacity 1) inside those hours.
export async function createAdminBranch(
  db: Db,
  principal: AdminPrincipal,
  input: {
    slug: string;
    nameI18n: { en: string; ko: string; ja?: string | undefined; zh?: string | undefined };
    address?: string | undefined;
    googleMapLink?: string | null | undefined;
    maxPax?: number | undefined;
    bookingMode?: 'ONLINE' | 'WALK_IN_ONLY' | 'HIDDEN' | undefined;
  },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const now = clock.now();
  const branch = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(branches)
      .values({
        slug: input.slug,
        nameI18n: JSON.parse(JSON.stringify(input.nameI18n)) as I18nText, // drops undefined ja/zh keys
        address: input.address ?? '',
        googleMapLink: input.googleMapLink ?? null,
        // New branches go last in the booking-site order.
        displayOrder: sql`(SELECT COALESCE(MAX(${branches.displayOrder}), 0) + 1 FROM ${branches})`,
        ...(input.maxPax !== undefined ? { maxPax: input.maxPax } : {}),
        // Hidden from the public site until hours/slots are reviewed, unless the caller says otherwise.
        bookingMode: input.bookingMode ?? 'HIDDEN',
      })
      .onConflictDoNothing({ target: branches.slug })
      .returning();
    if (!row) {
      throw new ConflictError('CONFLICT', 'Branch slug already exists.', { reason: 'SLUG_ALREADY_EXISTS' });
    }
    // Column defaults (11:30–21:00, no break) are the standard hours.
    const hours = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      isClosed: false,
      openTime: '11:30:00',
      closeTime: '21:00:00',
    }));
    await tx.insert(branchOperatingHours).values(hours.map((h) => ({ branchId: row.id, ...h })));
    const times = generateSlotTimes(hours);
    await tx.insert(slotDefaults).values(times.map((slotTime) => ({ branchId: row.id, slotTime, capacity: 1 })));
    await writeActivityLog(tx, {
      actorType: 'ADMIN',
      actorId: principal.id,
      actorEmail: principal.email,
      actorName: principal.name,
      action: 'BRANCH_CREATE',
      targetType: 'BRANCH',
      targetId: row.id,
      targetSummary: row.nameI18n.ko,
      changes: { slug: row.slug, bookingMode: row.bookingMode, slotCount: times.length },
    });
    return row;
  });
  eventBus.emit({ type: 'SLOT_CHANGED', branchId: branch.id, occurredAt: now.toISOString() });
  return (await listAdminBranches(db, { ...principal, branchIds: [branch.id] }))[0]!;
}

// 8.5 Analytics overview (reservation-api.md 8.5)
export type AnalyticsGroupBy = 'day' | 'week' | 'month';

function bucketOf(ymd: string, groupBy: AnalyticsGroupBy): string {
  if (groupBy === 'month') return ymd.slice(0, 7);
  if (groupBy === 'week') return addDaysYmd(ymd, -((getKstDayOfWeek(ymd) + 6) % 7)); // Monday start
  return ymd;
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : Number((num / den).toFixed(3)));
const usd = (n: number) => Number(n.toFixed(2));

interface AnalyticsCounter {
  reservations: number;
  pax: number;
  confirmed: number;
  noShow: number;
  cancelled: number;
  pastConfirmed: number;
  pastNoShow: number;
  captured: number;
  net: number;
}

export async function getAdminAnalytics(
  db: Db,
  principal: AdminPrincipal,
  query: { dateFrom: string; dateTo: string; branchIds?: string; branchId?: string; groupBy?: AnalyticsGroupBy },
  clock: ClockPort,
) {
  assertDateRange(query.dateFrom, query.dateTo, 366);
  const groupBy = query.groupBy ?? 'day';
  const now = clock.now();
  const allowed = resolveAllowedBranchFilter(principal, query.branchIds, query.branchId);

  const [resRows, branchRows] = allowed.length
    ? await Promise.all([
        db
          .select({
            id: reservations.id,
            branchId: reservations.branchId,
            reservedDate: reservations.reservedDate,
            slotTime: reservations.slotTime,
            reservedAt: reservations.reservedAt,
            status: reservations.status,
            pax: reservations.pax,
            guestCountryCode: reservations.guestCountryCode,
          })
          .from(reservations)
          .where(
            and(
              inArray(reservations.branchId, allowed),
              gte(reservations.reservedDate, query.dateFrom),
              lte(reservations.reservedDate, query.dateTo),
              // PENDING_PAYMENT / EXPIRED never count; BRANCH_TRANSFER originals are excluded everywhere.
              inArray(reservations.status, [...STAFF_VISIBLE_STATUSES]),
              sql`${reservations.cancelReason} IS DISTINCT FROM 'BRANCH_TRANSFER'`,
            ),
          ),
        db
          .select({ id: branches.id, nameI18n: branches.nameI18n })
          .from(branches)
          .where(inArray(branches.id, allowed))
          .orderBy(asc(branches.displayOrder), asc(branches.slug)),
      ])
    : [[], []];

  // Net captured = captured - refunded; net settlement = net_amount - (refunded - fee PayPal returned).
  const paymentsByRes = new Map<string, { captured: number; net: number }>();
  if (resRows.length) {
    const payRows = await db
      .select()
      .from(reservationPayments)
      .where(
        and(
          inArray(reservationPayments.reservationId, resRows.map((r) => r.id)),
          sql`${reservationPayments.provider} <> 'legacy_squarespace'`,
        ),
      );
    for (const p of payRows) {
      const agg = paymentsByRes.get(p.reservationId) ?? { captured: 0, net: 0 };
      if (p.capturedAmount != null && p.status !== 'CAPTURE_DECLINED') {
        const refunded = Number(p.refundedAmount ?? 0);
        agg.captured += Number(p.capturedAmount) - refunded;
        // Fee not known yet: left out of the net sum instead of counted as fee-free (payment-and-deposit-policy.md 7.1.4).
        if (p.netAmount != null) agg.net += Number(p.netAmount) - (refunded - Number(p.refundedFee ?? 0));
      }
      paymentsByRes.set(p.reservationId, agg);
    }
  }

  const counter = (): AnalyticsCounter => ({
    reservations: 0,
    pax: 0,
    confirmed: 0,
    noShow: 0,
    cancelled: 0,
    pastConfirmed: 0,
    pastNoShow: 0,
    captured: 0,
    net: 0,
  });
  const at = (m: Map<string, AnalyticsCounter>, k: string) => {
    let c = m.get(k);
    if (!c) m.set(k, (c = counter()));
    return c;
  };

  const total = counter();
  const byBranch = new Map<string, AnalyticsCounter>();
  const bySlot = new Map<string, AnalyticsCounter>();
  const byBucket = new Map<string, AnalyticsCounter>();
  const byCountry = new Map<string, AnalyticsCounter>();
  // Every bucket in range shows up, empty ones included, so the trend axis has no gaps.
  if (allowed.length) for (let d = query.dateFrom; d <= query.dateTo; d = addDaysYmd(d, 1)) at(byBucket, bucketOf(d, groupBy));

  for (const r of resRows) {
    const past = r.reservedAt.getTime() <= now.getTime();
    const pay = paymentsByRes.get(r.id);
    for (const c of [
      total,
      at(byBranch, r.branchId),
      at(bySlot, toHHMM(r.slotTime)),
      at(byBucket, bucketOf(r.reservedDate, groupBy)),
      at(byCountry, r.guestCountryCode || 'UNKNOWN'),
    ]) {
      c.reservations += 1;
      c.pax += r.pax;
      if (r.status === 'CONFIRMED') {
        c.confirmed += 1;
        if (past) c.pastConfirmed += 1;
      } else if (r.status === 'NO_SHOW') {
        c.noShow += 1;
        if (past) c.pastNoShow += 1;
      } else c.cancelled += 1;
      if (pay) {
        c.captured += pay.captured;
        c.net += pay.net;
      }
    }
  }

  const booked = (c: AnalyticsCounter) => c.confirmed + c.noShow;
  const noShowRate = (c: AnalyticsCounter) => ratio(c.pastNoShow, c.pastConfirmed + c.pastNoShow);

  return {
    period: { dateFrom: query.dateFrom, dateTo: query.dateTo, groupBy },
    summary: {
      totalReservations: total.reservations,
      totalPax: total.pax,
      bookedTeams: booked(total),
      confirmedCount: total.confirmed,
      noShowCount: total.noShow,
      cancelledCount: total.cancelled,
      noShowRate: noShowRate(total),
      cancelRate: ratio(total.cancelled, total.reservations),
      depositCapturedUsd: usd(total.captured),
      depositNetSettlementUsd: usd(total.net),
    },
    byBranch: branchRows.map((b) => {
      const c = at(byBranch, b.id);
      return {
        branchId: b.id,
        branchNameKo: b.nameI18n.ko ?? b.nameI18n.en,
        bookedTeams: booked(c),
        noShowRate: noShowRate(c),
        depositCapturedUsd: usd(c.captured),
        depositNetSettlementUsd: usd(c.net),
      };
    }),
    bySlotTime: [...bySlot.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([slotTime, c]) => ({
        slotTime,
        bookedTeams: booked(c),
      })),
    byCountry: [...byCountry.entries()]
      .map(([countryCode, c]) => ({
        countryCode,
        reservations: c.reservations,
        pax: c.pax,
        share: ratio(c.reservations, total.reservations),
        cancelledCount: c.cancelled,
        visitedCount: c.pastConfirmed,
        cancelRate: ratio(c.cancelled, c.reservations),
        // 방문 완료 = CONFIRMED whose time has passed; upcoming confirmed count in neither rate.
        visitedRate: ratio(c.pastConfirmed, c.reservations),
      }))
      .sort((a, b) => b.reservations - a.reservations),
    trend: [...byBucket.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([bucket, c]) => ({
        bucket,
        reservations: c.reservations,
        pax: c.pax,
        confirmed: c.confirmed,
        noShow: c.noShow,
        cancelled: c.cancelled,
      })),
  };
}
