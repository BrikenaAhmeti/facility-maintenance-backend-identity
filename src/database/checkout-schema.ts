import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { organizations, registrationRequests } from './identity-schema';
import { planVersions } from './plan-catalog-schema';
import { quotes, type QuoteExtra } from './quote-schema';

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
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'restrict' }),
    billingPeriod: billingPeriod('billing_period').notNull(),
    status: subscriptionStatus('status').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: 'subscriptions_registration_quote_fk',
      columns: [table.registrationRequestId],
      foreignColumns: [registrationQuotes.registrationRequestId],
    }).onDelete('restrict'),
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
    status: invoiceStatus('status').default('pending').notNull(),
    currency: text('currency').notNull(),
    totalCents: integer('total_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('invoices_subscription_sequence_unique').on(table.subscriptionId, table.sequence),
    check('invoices_sequence_check', sql`${table.sequence} > 0`),
    check('invoices_total_check', sql`${table.totalCents} >= 0`),
  ],
);

type InvoiceLineCode = 'plan_base' | 'site_plan' | 'site_scope' | QuoteExtra['code'];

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
