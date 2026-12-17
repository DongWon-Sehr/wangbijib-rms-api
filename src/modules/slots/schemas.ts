import { z } from 'zod';
import { operatingHoursItemSchema } from '../branches/schemas.js';

export const bookingSessionBodySchema = z.object({
  turnstileToken: z.string().trim().min(1),
});

export const bookingSessionResponseSchema = z.object({
  data: z.object({
    bookingSessionToken: z.string(),
    expiresAt: z.iso.datetime(),
  }),
});

export const availabilityParamsSchema = z.object({
  slug: z.string().min(1),
});

export const availabilityHeadersSchema = z.object({
  'x-booking-session': z.string().optional(),
  // Manage page only: lets the booking's own date through even if it is beyond the current window.
  'x-manage-token': z.string().optional(),
});

export const availabilityQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pax: z.coerce.number().int().min(1),
});

export const availabilitySlotSchema = z.object({
  slotTime: z.string().regex(/^\d{2}:\d{2}$/),
  remainingTeams: z.number().int().min(0),
  status: z.enum(['AVAILABLE', 'FULL', 'BREAK_TIME', 'CLOSED']),
});

export const availabilityResponseSchema = z.object({
  data: z.object({
    branchSlug: z.string(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    pax: z.number().int().min(1),
    depositRequired: z.boolean(),
    depositAmountUsd: z.number().int().min(0),
    isPublicHoliday: z.boolean(),
    holidayName: z.string().nullable(),
    operatingHours: operatingHoursItemSchema,
    slots: z.array(availabilitySlotSchema),
  }),
});
