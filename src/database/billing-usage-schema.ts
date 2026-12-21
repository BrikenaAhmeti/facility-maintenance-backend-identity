import {
  bigint,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { LayoutUsageEvent, WorkOrderUsageEvent } from '../billing/billing-event-dto';
import { invoices } from './checkout-schema';

export const workOrderCharges = pgTable('work_order_charges', {
  workOrderId: uuid('work_order_id').primaryKey(),
  estimateRevision: integer('estimate_revision').notNull(),
  approvedBy: uuid('approved_by').notNull(),
  invoiceId: uuid('invoice_id')
    .notNull()
    .unique()
    .references(() => invoices.id),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull(),
});

export const workOrderUsage = pgTable(
  'work_order_usage',
  {
    clientId: uuid('client_id').notNull(),
    siteRef: uuid('site_ref').notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull(),
    snapshot: jsonb('snapshot').$type<WorkOrderUsageEvent>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.clientId, table.siteRef] })],
);

export const layoutUsage = pgTable('layout_usage', {
  clientId: uuid('client_id').primaryKey(),
  snapshot: jsonb('snapshot').$type<LayoutUsageEvent>().notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  eventId: text('event_id').notNull(),
});
