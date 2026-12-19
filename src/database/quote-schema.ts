import { sql } from 'drizzle-orm';
import { check, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { RegistrationRequest, RegistrationSite } from './identity-schema';
import { planVersions } from './plan-catalog-schema';

export type QuoteExtra = {
  code: 'elevator_coordination' | 'heating' | 'extra_ac' | 'urgent' | 'round_the_clock';
  quantity: number;
  unitPriceCents: number;
};

export type QuoteSite = Pick<RegistrationSite, 'city' | 'address' | 'scope'> & {
  coveredUnitCount?: number;
  staffCount?: number;
  planPriceCents: number;
  siteSurchargeCents: number;
  extras: QuoteExtra[];
  monthlyTotalCents: number;
};

export type QuoteSnapshot = {
  currency: 'EUR';
  planCode: string;
  planName: string;
  planVersion: number;
  maintenanceMode: RegistrationRequest['maintenanceMode'];
  segmentCode: string;
  basePriceCents: number;
  sites: QuoteSite[];
};

export const quotes = pgTable(
  'quotes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    buyerEmail: text('buyer_email').notNull(),
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'restrict' }),
    snapshot: jsonb('snapshot').$type<QuoteSnapshot>().notNull(),
    monthlyTotalCents: integer('monthly_total_cents').notNull(),
    annualTotalCents: integer('annual_total_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('quotes_monthly_total_check', sql`${table.monthlyTotalCents} >= 0`),
    check(
      'quotes_annual_total_check',
      sql`${table.annualTotalCents} = ${table.monthlyTotalCents}::bigint * 10`,
    ),
    check(
      'quotes_lifetime_check',
      sql`${table.expiresAt} = ${table.createdAt} + interval '30 minutes'`,
    ),
  ],
);

export type Quote = typeof quotes.$inferSelect;
