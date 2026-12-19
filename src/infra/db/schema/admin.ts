import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { branches } from './branches.js';
import { createdAt, updatedAt } from './columns.js';
import { reservations } from './reservations.js';

export const ADMIN_ROLES = ['ADMIN', 'MANAGER', 'VIEWER'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

// Test mode (super admin only): the role a session pretends to have. SUPER_ADMIN = ADMIN + is_super_admin.
export const TEST_ROLES = ['VIEWER', 'MANAGER', 'ADMIN', 'SUPER_ADMIN'] as const;
export type TestRole = (typeof TEST_ROLES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'DISABLED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const OAUTH_PROVIDERS = ['google', 'kakao'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

// data-model.md 3.4
export const adminUsers = pgTable(
  'admin_users',
  {
    id: uuid().primaryKey().defaultRandom(),
    email: text().unique(),
    name: text().notNull(),
    role: text({ enum: ADMIN_ROLES }).notNull().default('VIEWER'),
    // Super admin: an ADMIN with system-level access (migration, raw notification logs). BOOTSTRAP_ADMIN_EMAIL gets it automatically.
    isSuperAdmin: boolean().notNull().default(false),
    approvalStatus: text({ enum: APPROVAL_STATUSES }).notNull().default('PENDING'),
    approvedBy: uuid().references((): AnyPgColumn => adminUsers.id, { onDelete: 'set null' }),
    approvedAt: timestamp({ withTimezone: true }),
    rejectedReason: text(),
    rejectedAt: timestamp({ withTimezone: true }),
    // Per-admin "clear all" of the header popovers: items at or before these times are hidden for this admin only.
    activityFeedClearedAt: timestamp({ withTimezone: true }),
    notificationItemsClearedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('chk_admin_users_role', sql`${t.role} IN ('ADMIN','MANAGER','VIEWER')`),
    check('chk_admin_users_super_admin', sql`NOT ${t.isSuperAdmin} OR ${t.role} = 'ADMIN'`),
    check(
      'chk_admin_users_approval_status',
      sql`${t.approvalStatus} IN ('PENDING','APPROVED','REJECTED','DISABLED')`,
    ),
  ],
);

export const userOauthAccounts = pgTable(
  'user_oauth_accounts',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
    provider: text({ enum: OAUTH_PROVIDERS }).notNull(),
    providerUserId: text().notNull(),
    providerEmail: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('uq_user_oauth_accounts_provider_uid').on(t.provider, t.providerUserId),
    check('chk_user_oauth_accounts_provider', sql`${t.provider} IN ('google','kakao')`),
  ],
);

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
    tokenHash: text().notNull().unique(),
    ip: text(),
    userAgent: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
    // Test mode: set only by a real super admin; the session is authorized as this role/branches until cleared or logout.
    testRole: text({ enum: TEST_ROLES }),
    testBranchIds: uuid().array(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'chk_admin_sessions_test_role',
      sql`${t.testRole} IS NULL OR ${t.testRole} IN ('VIEWER','MANAGER','ADMIN','SUPER_ADMIN')`,
    ),
    index('idx_admin_sessions_active_user')
      .on(t.userId)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

export const userBranchPermissions = pgTable(
  'user_branch_permissions',
  {
    userId: uuid().notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
    branchId: uuid().notNull().references(() => branches.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.branchId] })],
);

// data-model.md 3.2
export const reservationReads = pgTable(
  'reservation_reads',
  {
    userId: uuid().notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
    reservationId: uuid().notNull().references(() => reservations.id, { onDelete: 'cascade' }),
    readAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.reservationId] }),
    // Reservation deletes (retention) cascade here; the PK leads with user_id.
    index('idx_reservation_reads_reservation').on(t.reservationId),
  ],
);

// data-model.md 3.2: per-admin dismissal of one header notification (item_key = the API item id, e.g. `bounce:<uuid>`,
// or `activity:<activity_log id>`). Hides the item for this admin until it occurs again after dismissed_at.
export const notificationDismissals = pgTable(
  'notification_dismissals',
  {
    userId: uuid().notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
    itemKey: text().notNull(),
    dismissedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.itemKey] })],
);

// data-model.md 3.2: Web Push subscription of one console device (home-screen app / browser). Bound to the login session
// it was saved in, so logout, session expiry or a revoked session stops the pushes; the console saves it again after login.
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    endpoint: text().primaryKey(),
    sessionId: uuid().notNull().references(() => adminSessions.id, { onDelete: 'cascade' }),
    p256dh: text().notNull(),
    auth: text().notNull(),
    // Newest alert item already pushed to this device: only items after it push again.
    notifiedUntil: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index('idx_push_subscriptions_session').on(t.sessionId)],
);

export const ACTOR_TYPES = ['GUEST', 'ADMIN', 'SYSTEM', 'WEBHOOK'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

// data-model.md 3.4
export const activityLogs = pgTable(
  'activity_logs',
  {
    id: uuid().primaryKey().defaultRandom(),
    createdAt: createdAt(),
    actorType: text({ enum: ACTOR_TYPES }).notNull(),
    actorId: uuid(),
    actorEmail: text(),
    actorName: text(),
    ip: text(),
    action: text().notNull(),
    targetType: text().notNull(),
    targetId: text(),
    targetSummary: text(),
    changesJson: jsonb('changes_json').$type<Record<string, unknown>>().notNull().default({}),
    details: text(),
    status: text({ enum: ['SUCCESS', 'FAILURE'] }).notNull().default('SUCCESS'),
  },
  (t) => [
    check('chk_activity_logs_actor_type', sql`${t.actorType} IN ('GUEST','ADMIN','SYSTEM','WEBHOOK')`),
    check('chk_activity_logs_status', sql`${t.status} IN ('SUCCESS','FAILURE')`),
    index('idx_activity_logs_created_at').on(sql`${t.createdAt} DESC`),
    index('idx_activity_logs_target').on(t.targetType, t.targetId),
  ],
);
