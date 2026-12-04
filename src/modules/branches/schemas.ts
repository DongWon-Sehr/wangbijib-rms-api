import { z } from 'zod';

const hhmm = z.string().regex(/^\d{2}:\d{2}$/);

export const i18nTextSchema = z.object({
  en: z.string(),
  ko: z.string(),
  ja: z.string().optional(),
  zh: z.string().optional(),
});

export const partialI18nTextSchema = z.object({
  en: z.string().optional(),
  ko: z.string().optional(),
  ja: z.string().optional(),
  zh: z.string().optional(),
});

export const operatingHoursItemSchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  isClosed: z.boolean(),
  openTime: hhmm,
  closeTime: hhmm,
  breakStartTime: hhmm.nullable(),
  breakEndTime: hhmm.nullable(),
});

export const publicBranchSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  displayOrder: z.number().int(),
  bookingMode: z.enum(['ONLINE', 'WALK_IN_ONLY']),
  isNew: z.boolean(),
  nameI18n: i18nTextSchema,
  descriptionI18n: partialI18nTextSchema,
  address: z.string(),
  googleMapLink: z.string().nullable(),
  googleMapEmbedUrl: z.string().nullable(),
  maxPax: z.number().int(),
  bookingCutoffHours: z.number().int(),
  modifyCutoffMinutes: z.number().int(),
  cancelCutoffMinutes: z.number().int(),
  maxAdvanceDays: z.number().int(),
  promoTextI18n: partialI18nTextSchema.nullable(),
  operatingHours: z.array(operatingHoursItemSchema),
});

export const listPublicBranchesResponseSchema = z.object({
  data: z.array(publicBranchSchema),
});
