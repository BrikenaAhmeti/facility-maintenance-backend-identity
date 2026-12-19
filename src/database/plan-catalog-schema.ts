import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  integer,
  pgTable,
  primaryKey,
  text,
  time,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { maintenanceMode, organizationType } from './identity-schema';

export const customerSegments = pgTable('customer_segments', {
  code: text('code').primaryKey(),
  organizationType: organizationType('organization_type').notNull(),
  nameEn: text('name_en').notNull(),
  nameSq: text('name_sq').notNull(),
});

export const planVersions = pgTable(
  'plan_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    version: integer('version').notNull(),
    maintenanceMode: maintenanceMode('maintenance_mode').notNull(),
    billingIntervalMonths: integer('billing_interval_months').notNull(),
    basePriceCents: integer('base_price_cents').notNull(),
  },
  (table) => [
    uniqueIndex('plan_versions_code_version_unique').on(table.code, table.version),
    check('plan_versions_version_check', sql`${table.version} > 0`),
    check('plan_versions_billing_interval_check', sql`${table.billingIntervalMonths} > 0`),
    check('plan_versions_base_price_check', sql`${table.basePriceCents} >= 0`),
  ],
);

export const planSitePricing = pgTable(
  'plan_site_pricing',
  {
    planVersionId: uuid('plan_version_id')
      .primaryKey()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    includedSites: integer('included_sites').notNull(),
    extraSitePriceCents: integer('extra_site_price_cents').notNull(),
  },
  (table) => [
    check('plan_site_pricing_included_sites_check', sql`${table.includedSites} >= 0`),
    check('plan_site_pricing_extra_site_price_check', sql`${table.extraSitePriceCents} >= 0`),
  ],
);

export const planCategoryCoverage = pgTable(
  'plan_category_coverage',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    categoryCode: text('category_code').notNull(),
    covered: boolean('covered').notNull(),
  },
  (table) => [primaryKey({ columns: [table.planVersionId, table.categoryCode] })],
);

export const planItemCoverage = pgTable(
  'plan_item_coverage',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    itemTypeId: text('item_type_id').notNull(),
    covered: boolean('covered').notNull(),
  },
  (table) => [primaryKey({ columns: [table.planVersionId, table.itemTypeId] })],
);

export const planServiceHours = pgTable(
  'plan_service_hours',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    isoWeekday: integer('iso_weekday').notNull(),
    opensAt: time('opens_at').notNull(),
    closesAt: time('closes_at').notNull(),
    timeZone: text('time_zone').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.planVersionId, table.isoWeekday, table.opensAt] }),
    check('plan_service_hours_weekday_check', sql`${table.isoWeekday} between 1 and 7`),
    check('plan_service_hours_window_check', sql`${table.opensAt} < ${table.closesAt}`),
  ],
);

export const planLimits = pgTable(
  'plan_limits',
  {
    planVersionId: uuid('plan_version_id')
      .primaryKey()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    maxNodes: integer('max_nodes').notNull(),
    maxTechnicians: integer('max_technicians').notNull(),
  },
  (table) => [
    check('plan_limits_max_nodes_check', sql`${table.maxNodes} >= 0`),
    check('plan_limits_max_technicians_check', sql`${table.maxTechnicians} >= 0`),
  ],
);

export const planAddOns = pgTable(
  'plan_add_ons',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    code: text('code').notNull(),
    nameEn: text('name_en').notNull(),
    nameSq: text('name_sq').notNull(),
    priceCents: integer('price_cents').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.planVersionId, table.code] }),
    check('plan_add_ons_price_check', sql`${table.priceCents} >= 0`),
  ],
);
