import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { inList } from './columns.js';
import { reservations } from './reservations.js';

export const EMAIL_LOG_STATUSES = ['QUEUED', 'SENT', 'DELIVERED', 'BOUNCED', 'FAILED'] as const;
export type EmailLogStatus = (typeof EMAIL_LOG_STATUSES)[number];

export const TELEGRAM_TARGET_TYPES = ['BRANCH', 'HQ', 'ALERT', 'DEV'] as const;
export type TelegramTargetType = (typeof TELEGRAM_TARGET_TYPES)[number];

export const TELEGRAM_LOG_STATUSES = ['SENT', 'FAILED', 'SKIPPED'] as const;
export type TelegramLogStatus = (typeof TELEGRAM_LOG_STATUSES)[number];

export const WEBHOOK_PROVIDERS = ['paypal', 'stripe', 'brevo'] as const;
export type WebhookProvider = (typeof WEBHOOK_PROVIDERS)[number];

export const WEBHOOK_STATUSES = ['RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED'] as const;
export type WebhookStatus = (typeof WEBHOOK_STATUSES)[number];

// Deposit (PG) jobs, the same for every provider (data-model.md 3.5).
export const PAYMENT_JOB_TYPES = ['PAYMENT_VOID', 'PAYMENT_CAPTURE', 'PAYMENT_REFUND'] as const;
export type PaymentJobType = (typeof PAYMENT_JOB_TYPES)[number];
// Pre-1.4.0 spellings of the same jobs. Release 1 (1.4.0) still writes them: a 1.3.0 container (deploy overlap,
// rollback) marks a job type it does not know DONE without running it. Release 2 renames the rows and drops these.
export const LEGACY_PAYMENT_JOB_TYPES = { PAYMENT_VOID: 'PAYPAL_VOID', PAYMENT_CAPTURE: 'PAYPAL_CAPTURE', PAYMENT_REFUND: 'PAYPAL_REFUND' } as const;
/** The job_type value written for a deposit job (release 2: the PAYMENT_* name itself). */
export const paymentJobDbType = (t: PaymentJobType) => LEGACY_PAYMENT_JOB_TYPES[t];
/** Every stored job_type of the deposit jobs, both spellings, for reads. */
export const PAYMENT_JOB_DB_TYPES = [...PAYMENT_JOB_TYPES, ...Object.values(LEGACY_PAYMENT_JOB_TYPES)];
/** The PAYMENT_* name of a stored job_type, or null when it is not a deposit job. */
export function toPaymentJobType(stored: string): PaymentJobType | null {
  if ((PAYMENT_JOB_TYPES as readonly string[]).includes(stored)) return stored as PaymentJobType;
  return PAYMENT_JOB_TYPES.find((t) => LEGACY_PAYMENT_JOB_TYPES[t] === stored) ?? null;
}

export const OUTBOX_JOB_TYPES = [...PAYMENT_JOB_DB_TYPES, 'EMAIL_SEND', 'TELEGRAM_SEND'] as const;
export type OutboxJobType = (typeof OUTBOX_JOB_TYPES)[number];

// mail_templates.system_code values renamed in 1.4.0 (old -> new). Release 1 reads both: the row keeps its old code
// until release 2 renames it, and a renamed row must still work under a release-1 container.
export const RENAMED_SYSTEM_CODES: Record<string, string> = { LEGACY_DEPOSIT_PENDING: 'DEPOSIT_REQUESTED' };
/** A system code and its pre-rename spellings, for system_code lookups. */
export const systemCodeVariants = (code: string): string[] => [
  code,
  ...Object.keys(RENAMED_SYSTEM_CODES).filter((old) => RENAMED_SYSTEM_CODES[old] === code),
];
export const normalizeSystemCode = <T extends string | null>(code: T): T => ((code && RENAMED_SYSTEM_CODES[code]) ?? code) as T;


export const OUTBOX_JOB_STATUSES = ['PENDING', 'RUNNING', 'DONE', 'DEAD'] as const;
export type OutboxJobStatus = (typeof OUTBOX_JOB_STATUSES)[number];

export const mailTemplates = pgTable('mail_templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  // Set for the automatic mails (SystemEmailTemplateCode): edit only, never deleted/deactivated. NULL = staff template.
  systemCode: text('system_code').unique(),
  name: text('name').notNull(),
  subject: text('subject').notNull(),
  bodyHtml: text('body_html').notNull(),
  requiresAltBranch: boolean('requires_alt_branch').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// One shared mail signature: [[signature]] in any template body expands to this HTML before variables render.
export const mailSignature = pgTable(
  'mail_signature',
  {
    id: boolean('id').primaryKey().default(true),
    bodyHtml: text('body_html').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('chk_mail_signature_single_row', sql`${t.id}`)],
);

export const emailLogs = pgTable(
  'email_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationId: uuid('reservation_id').references(() => reservations.id, {
      onDelete: 'set null',
    }),
    templateId: uuid('template_id').references(() => mailTemplates.id, {
      onDelete: 'set null',
    }),
    systemTemplateCode: text('system_template_code'),
    recipientEmail: text('recipient_email').notNull(),
    subject: text('subject').notNull(),
    provider: text('provider').notNull().default('brevo'),
    providerMessageId: text('provider_message_id'),
    status: text('status').$type<EmailLogStatus>().notNull(),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    bouncedAt: timestamp('bounced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_email_logs_res_recipient_created').on(
      t.reservationId,
      t.recipientEmail,
      t.createdAt,
    ),
    index('idx_email_logs_provider_msg_id').on(t.providerMessageId),
    check('chk_email_logs_status', inList(t.status, EMAIL_LOG_STATUSES)),
  ],
);

export const telegramLogs = pgTable(
  'telegram_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationId: uuid('reservation_id').references(() => reservations.id, {
      onDelete: 'cascade',
    }),
    targetType: text('target_type').$type<TelegramTargetType>().notNull(),
    chatId: text('chat_id').notNull(),
    eventType: text('event_type').notNull(),
    status: text('status').$type<TelegramLogStatus>().notNull(),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_telegram_logs_res_created').on(t.reservationId, t.createdAt),
    check('chk_telegram_logs_target_type', inList(t.targetType, TELEGRAM_TARGET_TYPES)),
    check('chk_telegram_logs_status', inList(t.status, TELEGRAM_LOG_STATUSES)),
  ],
);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    provider: text('provider').$type<WebhookProvider>().notNull(),
    externalEventId: text('external_event_id').notNull(),
    eventType: text('event_type').notNull(),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
    status: text('status').$type<WebhookStatus>().notNull().default('RECEIVED'),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_webhook_events_provider_ext').on(t.provider, t.externalEventId),
    check('chk_webhook_events_provider', inList(t.provider, WEBHOOK_PROVIDERS)),
    check('chk_webhook_events_status', inList(t.status, WEBHOOK_STATUSES)),
  ],
);

export const outboxJobs = pgTable(
  'outbox_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    jobType: text('job_type').$type<OutboxJobType>().notNull(),
    reservationId: uuid('reservation_id'),
    paymentId: uuid('payment_id'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
    requestKey: text('request_key').notNull().unique(),
    status: text('status').$type<OutboxJobStatus>().notNull().default('PENDING'),
    attempts: smallint('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_outbox_jobs_status_next').on(t.status, t.nextAttemptAt),
    // data-model.md 3.5: per-reservation lookups (telegramStatus derivation, deposit job state).
    index('idx_outbox_jobs_reservation').on(t.reservationId, t.createdAt.desc()),
    check('chk_outbox_jobs_job_type', inList(t.jobType, OUTBOX_JOB_TYPES)),
    check('chk_outbox_jobs_status', inList(t.status, OUTBOX_JOB_STATUSES)),
  ],
);
