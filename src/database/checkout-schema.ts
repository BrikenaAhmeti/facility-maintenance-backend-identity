import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  organizations,
  registrationRequests,
  users,
  type RegistrationSite,
} from './identity-schema';
import { planVersions } from './plan-catalog-schema';
import { quotes, type QuoteExtra, type Quote } from './quote-schema';

export const billingPeriod = pgEnum('billing_period', ['monthly', 'annual']);
export const subscriptionStatus = pgEnum('subscription_status', ['pending', 'active', 'cancelled']);
export const invoiceStatus = pgEnum('invoice_status', ['pending', 'paid', 'void']);
export const paymentAttemptStatus = pgEnum('payment_attempt_status', [
  'pending',
  'succeeded',
  'failed',
  'cancelled',
]);
export const paymentOutcome = pgEnum('payment_outcome', ['success', 'decline', 'cancel']);
export const paymentMethod = pgEnum('payment_method', ['test', 'cash']);
export const invoiceKind = pgEnum('invoice_kind', [
  'initial',
  'renewal',
  'work_order',
  'plan_change',
]);
export const subscriptionChangeTiming = pgEnum('subscription_change_timing', [
  'payment',
  'renewal',
]);
export const subscriptionChangeState = pgEnum('subscription_change_state', [
  'quoted',
  'awaiting_payment',
  'scheduled',
  'applied',
  'blocked',
  'superseded',
]);

export const registrationQuotes = pgTable(
  'registration_quotes',
  {
    registrationRequestId: uuid('registration_request_id').primaryKey(),
    quoteId: uuid('quote_id')
      .notNull()
      .unique()
      .references(() => quotes.id, { onDelete: 'restrict' }),
    billingPeriod: billingPeriod('billing_period').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'registration_quotes_registration_request_fk',
      columns: [table.registrationRequestId],
      foreignColumns: [registrationRequests.id],
    }).onDelete('cascade'),
  ],
);

export const checkoutCredentials = pgTable(
  'checkout_credentials',
  {
    registrationRequestId: uuid('registration_request_id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: 'checkout_credentials_registration_quote_fk',
      columns: [table.registrationRequestId],
      foreignColumns: [registrationQuotes.registrationRequestId],
    }).onDelete('cascade'),
    check('checkout_credentials_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    registrationRequestId: uuid('registration_request_id').notNull().unique(),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'restrict',
    }),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'restrict' }),
    billingPeriod: billingPeriod('billing_period').notNull(),
    status: subscriptionStatus('status').default('pending').notNull(),
    anchorAt: timestamp('anchor_at', { withTimezone: true }),
    demo: boolean('demo').default(false).notNull(),
    cancelAt: timestamp('cancel_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: 'subscriptions_registration_quote_fk',
      columns: [table.registrationRequestId],
      foreignColumns: [registrationQuotes.registrationRequestId],
    }).onDelete('restrict'),
    index('subscriptions_organization_idx').on(table.organizationId),
    index('subscriptions_owner_idx').on(table.ownerId),
  ],
);

export type SubscriptionSelection = {
  sites: RegistrationSite[];
  pricing: Pick<Quote, 'snapshot' | 'monthlyTotalCents' | 'annualTotalCents'>;
};

export type SubscriptionProration = {
  termDays: number;
  remainingDays: number;
  termDifferenceCents: number;
  prepaidDifferenceCents: number;
  amountCents: number;
};

export const subscriptionChanges = pgTable(
  'subscription_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => subscriptions.id),
    fromChangeId: uuid('from_change_id'),
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id),
    selection: jsonb('selection').$type<SubscriptionSelection>().notNull(),
    timing: subscriptionChangeTiming('timing').notNull(),
    state: subscriptionChangeState('state').default('quoted').notNull(),
    termEndsAt: timestamp('term_ends_at', { withTimezone: true }).notNull(),
    proration: jsonb('proration').$type<SubscriptionProration>(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    blockedReason: text('blocked_reason'),
  },
  (table) => [
    index('subscription_changes_history_idx').on(
      table.subscriptionId,
      table.state,
      table.appliedAt,
    ),
    uniqueIndex('subscription_changes_one_pending')
      .on(table.subscriptionId)
      .where(sql`${table.state} in ('awaiting_payment', 'scheduled')`),
    check('subscription_changes_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
    check(
      'subscription_changes_proration_check',
      sql`(${table.timing} = 'payment') = (${table.proration} is not null)`,
    ),
  ],
);

export const invoices = pgTable(
  'invoices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'restrict' }),
    sequence: integer('sequence').notNull(),
    kind: invoiceKind('kind').default('initial').notNull(),
    planChangeId: uuid('plan_change_id').references(() => subscriptionChanges.id),
    renewalOn: date('renewal_on'),
    periods: integer('periods').default(1).notNull(),
    status: invoiceStatus('status').default('pending').notNull(),
    currency: text('currency').notNull(),
    totalCents: integer('total_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('invoices_subscription_sequence_unique').on(table.subscriptionId, table.sequence),
    unique('invoices_subscription_renewal_unique').on(table.subscriptionId, table.renewalOn),
    check('invoices_sequence_check', sql`${table.sequence} > 0`),
    check('invoices_periods_check', sql`${table.periods} between 1 and 12`),
    check('invoices_initial_check', sql`(${table.sequence} = 1) = (${table.kind} = 'initial')`),
    check(
      'invoices_renewal_check',
      sql`(${table.kind} = 'renewal') = (${table.renewalOn} is not null)`,
    ),
    check(
      'invoices_plan_change_check',
      sql`(${table.kind} <> 'plan_change' or ${table.planChangeId} is not null)
      and (${table.planChangeId} is null or ${table.kind} in ('plan_change', 'renewal'))`,
    ),
    uniqueIndex('invoices_plan_change_unique')
      .on(table.planChangeId)
      .where(sql`${table.kind} = 'plan_change'`),
    check('invoices_total_check', sql`${table.totalCents} >= 0`),
  ],
);

type InvoiceLineCode =
  | 'plan_base'
  | 'site_plan'
  | 'site_scope'
  | QuoteExtra['code']
  | 'work_order_parts'
  | 'work_order_labor'
  | 'work_order_visit'
  | 'plan_proration';

export const invoiceLines = pgTable(
  'invoice_lines',
  {
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    siteRef: uuid('site_ref'),
    code: text('code').$type<InvoiceLineCode>().notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceCents: integer('unit_price_cents').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.invoiceId, table.position] }),
    check('invoice_lines_position_check', sql`${table.position} > 0`),
    check('invoice_lines_quantity_check', sql`${table.quantity} > 0`),
    check('invoice_lines_unit_price_check', sql`${table.unitPriceCents} >= 0`),
  ],
);

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    attemptNumber: integer('attempt_number').notNull(),
    method: paymentMethod('method').default('test').notNull(),
    status: paymentAttemptStatus('status').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('payment_attempts_invoice_number_unique').on(table.invoiceId, table.attemptNumber),
    uniqueIndex('payment_attempts_one_pending_per_invoice')
      .on(table.invoiceId)
      .where(sql`${table.status} = 'pending'`),
    check('payment_attempts_number_check', sql`${table.attemptNumber} > 0`),
  ],
);

export const receipts = pgTable(
  'receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    invoiceId: uuid('invoice_id').notNull().unique(),
    attemptNumber: integer('attempt_number').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: 'receipts_payment_attempt_fk',
      columns: [table.invoiceId, table.attemptNumber],
      foreignColumns: [paymentAttempts.invoiceId, paymentAttempts.attemptNumber],
    }).onDelete('restrict'),
  ],
);

export const paymentResults = pgTable('payment_results', {
  eventId: uuid('event_id').primaryKey(),
  paymentAttemptId: uuid('payment_attempt_id')
    .notNull()
    .references(() => paymentAttempts.id, { onDelete: 'restrict' }),
  outcome: paymentOutcome('outcome').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
});

export const subscriptionTerms = pgTable(
  'subscription_terms',
  {
    invoiceId: uuid('invoice_id')
      .primaryKey()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  },
  (table) => [check('subscription_terms_dates_check', sql`${table.endsAt} > ${table.startsAt}`)],
);

export const renewalReminderKind = pgEnum('renewal_reminder_kind', [
  'missed',
  'warning',
  'suspended',
  'restored',
]);

export const renewalReminders = pgTable(
  'renewal_reminders',
  {
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'restrict' }),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    kind: renewalReminderKind('kind').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.subscriptionId, table.dueAt, table.kind] })],
);

export const renewalRecoveryLinks = pgTable('renewal_recovery_links', {
  subscriptionId: uuid('subscription_id')
    .primaryKey()
    .references(() => subscriptions.id, { onDelete: 'cascade' }),
  id: uuid('id').notNull().unique(),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  renewalOn: date('renewal_on').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const cashRecordingPermissions = pgTable('cash_recording_permissions', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'restrict' }),
  granted: boolean('granted').notNull(),
  changedBy: uuid('changed_by')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  changedAt: timestamp('changed_at', { withTimezone: true }).defaultNow().notNull(),
});

export const cashPayments = pgTable(
  'cash_payments',
  {
    invoiceId: uuid('invoice_id')
      .primaryKey()
      .references(() => receipts.invoiceId, { onDelete: 'restrict' }),
    collectorId: uuid('collector_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    amountCents: integer('amount_cents').notNull(),
    reference: text('reference').notNull(),
    collectedOn: date('collected_on').notNull(),
    paidThrough: date('paid_through').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('cash_payments_reference_unique').on(sql`lower(${table.reference})`),
    check('cash_payments_amount_check', sql`${table.amountCents} > 0`),
  ],
);

export const cashCorrections = pgTable(
  'cash_corrections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => cashPayments.invoiceId, { onDelete: 'restrict' }),
    recordedBy: uuid('recorded_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    deltaCents: integer('delta_cents').notNull(),
    reason: text('reason').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('cash_corrections_invoice_idx').on(table.invoiceId),
    check('cash_corrections_delta_check', sql`${table.deltaCents} <> 0`),
    check('cash_corrections_reason_check', sql`length(trim(${table.reason})) > 0`),
  ],
);

export const clientAccessGrants = pgTable(
  'client_access_grants',
  {
    organizationId: uuid('organization_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    grantedBy: uuid('granted_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    reason: text('reason').notNull(),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('client_access_grants_term_check', sql`${table.expiresAt} > ${table.grantedAt}`),
    check('client_access_grants_reason_check', sql`length(trim(${table.reason})) > 0`),
  ],
);

export type Subscription = typeof subscriptions.$inferSelect;
export type SubscriptionChange = typeof subscriptionChanges.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type CashPayment = typeof cashPayments.$inferSelect;
export type CashCorrection = typeof cashCorrections.$inferSelect;
