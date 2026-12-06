import { z } from 'zod';
import { ADMIN_ROLES, APPROVAL_STATUSES, OAUTH_PROVIDERS } from '../../infra/db/schema/admin.js';

export const oauthProviderParamsSchema = z.object({
  provider: z.enum(OAUTH_PROVIDERS),
});

export const oauthStartQuerySchema = z.object({
  redirectUri: z.url(),
});

export const oauthStartResponseSchema = z.object({
  data: z.object({
    provider: z.enum(OAUTH_PROVIDERS),
    state: z.string(),
    authorizeUrl: z.url(),
  }),
});

export const oauthCallbackBodySchema = z.object({
  code: z.string().min(1).max(2048),
  redirectUri: z.url(),
  state: z.string().min(1).max(512),
});

export const adminProfileSchema = z.object({
  id: z.uuid(),
  email: z.string().nullable(),
  name: z.string(),
  role: z.enum(ADMIN_ROLES),
  approvalStatus: z.enum(APPROVAL_STATUSES),
  providers: z.array(z.enum(OAUTH_PROVIDERS)),
  branchIds: z.array(z.uuid()),
  // admin_users.is_super_admin: the console shows migration and raw notification logs only when true.
  isSuperAdmin: z.boolean(),
});

export const adminMeResponseSchema = z.object({
  data: adminProfileSchema,
});

export const logoutResponseSchema = z.object({
  data: z.object({
    loggedOut: z.literal(true),
  }),
});
