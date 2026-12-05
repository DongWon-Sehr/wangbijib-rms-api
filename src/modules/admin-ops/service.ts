import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '../../infra/db/client.js';
import {
  activityLogs,
  adminSessions,
  adminUsers,
  branchOperatingHours,
  branches,
  mailTemplates,
  publicHolidays,
  reservationPayments,
  reservations,
  slotDefaults,
  slotOverrides,
  telegramChannels,
  userBranchPermissions,
  type AdminRole,
  type ApprovalStatus,
} from '../../infra/db/schema/index.js';
import type { AppEventBus } from '../../infra/events/event-bus.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../infra/http/errors.js';
import type { ClockPort } from '../../ports/clock.port.js';
import { writeActivityLog } from '../audit/activity-log.js';
import { assertBranchAccess } from '../auth/guard.js';
import type { AdminPrincipal } from '../auth/session.js';
import { toHHMM } from '../slots/policy.js';

function sanitizeTemplateHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<form[\s\S]*?>[\s\S]*?<\/form>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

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
    bookingCutoffHours: b.bookingCutoffHours,
    modifyCutoffMinutes: b.modifyCutoffMinutes,
    cancelCutoffMinutes: b.cancelCutoffMinutes,
    maxAdvanceDays: b.maxAdvanceDays,
    bookingMode: b.bookingMode,
    holidayUsesSundayHours: b.holidayUsesSundayHours,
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
    'displayOrder',
    'maxPax',
    'bookingCutoffHours',
    'modifyCutoffMinutes',
    'cancelCutoffMinutes',
    'maxAdvanceDays',
    'bookingMode',
    'holidayUsesSundayHours',
    'telegramChatId',
  ] as const;

  for (const k of allowedKeys) {
    if (body[k] !== undefined) patch[k] = body[k];
  }

  const [updated] = await db
    .update(branches)
    .set(patch)
    .where(eq(branches.id, branchId))
    .returning();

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
    action: 'OPERATING_HOURS_UPDATE',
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
  const now = clock.now();
  await db.transaction(async (tx) => {
    await tx.delete(slotDefaults).where(eq(slotDefaults.branchId, branchId));
    if (slots.length) {
      await tx.insert(slotDefaults).values(
        slots.map((s) => ({
          branchId,
          slotTime: `${s.slotTime}:00`,
          capacity: s.capacity,
          updatedAt: now,
        })),
      );
    }
  });
  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'SLOT_DEFAULTS_UPDATE',
    targetType: 'BRANCH',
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
    action: 'SLOT_OVERRIDE_UPDATE',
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
    action: 'HOLIDAY_CREATE',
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
      updatedAt: now,
    })
    .where(eq(publicHolidays.holidayDate, holidayDate));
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
): Promise<{ syncedCount: number }> {
  if (!serviceKey) {
    throw new ValidationError('DATA_GO_KR_SERVICE_KEY is not configured.');
  }
  const url = `https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo?solYear=${year}&numOfRows=100&_type=json&ServiceKey=${encodeURIComponent(serviceKey)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Holiday API returned ${res.status}`);
  const data = (await res.json()) as {
    response?: { body?: { items?: { item?: Array<{ locdate: number; dateName: string; isHoliday: string }> | { locdate: number; dateName: string; isHoliday: string } } } };
  };
  const rawItem = data.response?.body?.items?.item;
  const items = Array.isArray(rawItem) ? rawItem : rawItem ? [rawItem] : [];
  const holidays = items.filter((i) => i.isHoliday === 'Y');

  const now = clock.now();
  let syncedCount = 0;
  for (const h of holidays) {
    const s = String(h.locdate);
    const ymd = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    const [existing] = await db
      .select()
      .from(publicHolidays)
      .where(eq(publicHolidays.holidayDate, ymd))
      .limit(1);
    if (existing?.source === 'MANUAL') continue;
    await db
      .insert(publicHolidays)
      .values({ holidayDate: ymd, name: h.dateName, source: 'API', isActive: true, updatedAt: now })
      .onConflictDoUpdate({
        target: publicHolidays.holidayDate,
        set: { name: h.dateName, isActive: true, updatedAt: now },
      });
    syncedCount += 1;
  }

  await writeActivityLog(db, {
    actorType: principal ? 'ADMIN' : 'SYSTEM',
    actorId: principal?.id ?? null,
    actorEmail: principal?.email ?? null,
    actorName: principal?.name ?? null,
    action: 'HOLIDAY_SYNC',
    targetType: 'HOLIDAY',
    targetId: String(year),
    details: `synced=${syncedCount}`,
  });
  eventBus.emit({ type: 'SLOT_CHANGED', occurredAt: now.toISOString() });
  return { syncedCount };
}

// 8.1 Mail Templates
export async function listMailTemplates(db: Db) {
  const rows = await db.select().from(mailTemplates).orderBy(asc(mailTemplates.name));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    locale: r.locale,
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
    locale: string;
    subject: string;
    bodyHtml: string;
    requiresAltBranch: boolean;
  },
) {
  const [row] = await db
    .insert(mailTemplates)
    .values({
      name: input.name.trim(),
      locale: input.locale,
      subject: input.subject.trim(),
      bodyHtml: sanitizeTemplateHtml(input.bodyHtml),
      requiresAltBranch: input.requiresAltBranch,
      isActive: true,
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
    locale?: string;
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
      ...(patch.locale ? { locale: patch.locale } : {}),
      ...(patch.subject ? { subject: patch.subject.trim() } : {}),
      ...(patch.bodyHtml !== undefined ? { bodyHtml: sanitizeTemplateHtml(patch.bodyHtml) } : {}),
      ...(patch.requiresAltBranch !== undefined
        ? { requiresAltBranch: patch.requiresAltBranch }
        : {}),
      ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      updatedAt: clock.now(),
    })
    .where(eq(mailTemplates.id, id))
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
  const [row] = await db.delete(mailTemplates).where(eq(mailTemplates.id, id)).returning();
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

// 8.2 Users & Approvals
export async function listAdminUsers(db: Db) {
  const users = await db.select().from(adminUsers).orderBy(desc(adminUsers.createdAt));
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
    approvalStatus: u.approvalStatus,
    rejectedReason: u.rejectedReason,
    branchIds: permMap.get(u.id) ?? [],
    createdAt: u.createdAt.toISOString(),
  }));
}

export async function updateAdminUser(
  db: Db,
  principal: AdminPrincipal,
  userId: string,
  patch: {
    role?: AdminRole;
    approvalStatus?: ApprovalStatus;
    rejectedReason?: string | null;
    branchIds?: string[];
  },
  clock: ClockPort,
  eventBus: AppEventBus,
) {
  const [target] = await db.select().from(adminUsers).where(eq(adminUsers.id, userId)).limit(1);
  if (!target) throw new NotFoundError('Admin user not found.');

  // Protect last active APPROVED ADMIN
  const demotingAdmin =
    target.role === 'ADMIN' &&
    target.approvalStatus === 'APPROVED' &&
    ((patch.role && patch.role !== 'ADMIN') ||
      (patch.approvalStatus && patch.approvalStatus !== 'APPROVED'));

  if (demotingAdmin) {
    const [{ cnt }] = (await db
      .select({ cnt: sql<number>`count(*)::int` })
      .from(adminUsers)
      .where(and(eq(adminUsers.role, 'ADMIN'), eq(adminUsers.approvalStatus, 'APPROVED')))) as [
      { cnt: number },
    ];
    if (cnt <= 1) {
      throw new ConflictError('LAST_ADMIN_PROTECTED', 'Cannot demote or disable the last active ADMIN.');
    }
  }

  const now = clock.now();
  await db.transaction(async (tx) => {
    await tx
      .update(adminUsers)
      .set({
        ...(patch.role ? { role: patch.role } : {}),
        ...(patch.approvalStatus ? { approvalStatus: patch.approvalStatus } : {}),
        ...(patch.approvalStatus === 'APPROVED'
          ? { approvedBy: principal.id, approvedAt: now, rejectedReason: null, rejectedAt: null }
          : {}),
        ...(patch.approvalStatus === 'REJECTED'
          ? {
              approvedBy: principal.id,
              rejectedReason: patch.rejectedReason ?? '관리자 거절',
              rejectedAt: now,
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(adminUsers.id, userId));

    if (patch.branchIds) {
      await tx.delete(userBranchPermissions).where(eq(userBranchPermissions.userId, userId));
      if (patch.branchIds.length) {
        await tx
          .insert(userBranchPermissions)
          .values(patch.branchIds.map((branchId) => ({ userId, branchId })));
      }
    }

    if (patch.approvalStatus === 'REJECTED' || patch.approvalStatus === 'DISABLED') {
      await tx
        .update(adminSessions)
        .set({ revokedAt: now })
        .where(eq(adminSessions.userId, userId));
    }
  });

  await writeActivityLog(db, {
    actorType: 'ADMIN',
    actorId: principal.id,
    actorEmail: principal.email,
    actorName: principal.name,
    action: 'USER_UPDATE',
    targetType: 'ADMIN_USER',
    targetId: userId,
    targetSummary: `${target.name} (${target.email ?? 'no-email'})`,
    changes: patch as Record<string, unknown>,
  });

  eventBus.emit({ type: 'USER_APPROVAL_CHANGED', occurredAt: now.toISOString() });
}

// 8.3 Activity Logs
export async function listActivityLogs(
  db: Db,
  query: { action?: string; actorType?: string; page: number; pageSize: number },
) {
  const conds = [];
  if (query.action) conds.push(eq(activityLogs.action, query.action));
  if (query.actorType) conds.push(eq(activityLogs.actorType, query.actorType as 'ADMIN' | 'GUEST' | 'SYSTEM' | 'WEBHOOK'));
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
      actorEmail: r.actorEmail,
      actorName: r.actorName,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      targetSummary: r.targetSummary,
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

// 8.4 Analytics
export async function getAdminAnalytics(
  db: Db,
  principal: AdminPrincipal,
  query: { dateFrom: string; dateTo: string; branchIds?: string },
) {
  const requested = query.branchIds
    ? query.branchIds.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const allowed = requested.length
    ? requested.filter((id) => principal.role === 'ADMIN' || principal.branchIds.includes(id))
    : principal.branchIds;

  if (!allowed.length) {
    return {
      summary: {
        totalReservations: 0,
        confirmedCount: 0,
        cancelledCount: 0,
        noShowCount: 0,
        totalPax: 0,
        depositAuthorizedUsd: 0,
        depositCapturedUsd: 0,
        depositNetSettlementUsd: 0,
      },
      byBranch: [],
      byCountry: [],
    };
  }

  const resRows = await db
    .select({
      id: reservations.id,
      branchId: reservations.branchId,
      branchNameKo: sql<string>`${branches.nameI18n}->>'ko'`,
      status: reservations.status,
      cancelReason: reservations.cancelReason,
      pax: reservations.pax,
      guestCountryCode: reservations.guestCountryCode,
    })
    .from(reservations)
    .innerJoin(branches, eq(branches.id, reservations.branchId))
    .where(
      and(
        inArray(reservations.branchId, allowed),
        gte(reservations.reservedDate, query.dateFrom),
        lte(reservations.reservedDate, query.dateTo),
      ),
    );

  // Exclude BRANCH_TRANSFER cancelled originals from cancellation stats
  const validRows = resRows.filter((r) => r.cancelReason !== 'BRANCH_TRANSFER');
  const ids = validRows.map((r) => r.id);

  let depositAuthorizedUsd = 0;
  let depositCapturedUsd = 0;
  let depositNetSettlementUsd = 0;

  if (ids.length) {
    const payRows = await db
      .select()
      .from(reservationPayments)
      .where(inArray(reservationPayments.reservationId, ids));
    for (const p of payRows) {
      if (p.status === 'AUTHORIZED') depositAuthorizedUsd += Number(p.authorizedAmount);
      if (p.capturedAmount != null) {
        const refunded = Number(p.refundedAmount ?? 0);
        const netCap = Math.max(0, Number(p.capturedAmount) - refunded);
        depositCapturedUsd += netCap;
        depositNetSettlementUsd +=
          p.netAmount != null ? Math.max(0, Number(p.netAmount) - refunded) : netCap;
      }
    }
  }

  const branchAgg = new Map<string, { branchId: string; branchNameKo: string; count: number; pax: number }>();
  const countryAgg = new Map<string, number>();

  let confirmedCount = 0;
  let cancelledCount = 0;
  let noShowCount = 0;
  let totalPax = 0;

  for (const r of validRows) {
    if (r.status === 'CONFIRMED') confirmedCount += 1;
    else if (r.status === 'CANCELLED') cancelledCount += 1;
    else if (r.status === 'NO_SHOW') noShowCount += 1;
    totalPax += r.pax;

    const b = branchAgg.get(r.branchId) ?? {
      branchId: r.branchId,
      branchNameKo: r.branchNameKo,
      count: 0,
      pax: 0,
    };
    b.count += 1;
    b.pax += r.pax;
    branchAgg.set(r.branchId, b);

    countryAgg.set(r.guestCountryCode, (countryAgg.get(r.guestCountryCode) ?? 0) + 1);
  }

  return {
    summary: {
      totalReservations: validRows.length,
      confirmedCount,
      cancelledCount,
      noShowCount,
      totalPax,
      depositAuthorizedUsd: Number(depositAuthorizedUsd.toFixed(2)),
      depositCapturedUsd: Number(depositCapturedUsd.toFixed(2)),
      depositNetSettlementUsd: Number(depositNetSettlementUsd.toFixed(2)),
    },
    byBranch: [...branchAgg.values()].sort((a, b) => b.count - a.count),
    byCountry: [...countryAgg.entries()]
      .map(([countryCode, count]) => ({ countryCode, count }))
      .sort((a, b) => b.count - a.count),
  };
}
