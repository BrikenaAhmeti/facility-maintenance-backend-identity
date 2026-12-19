import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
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

export const cities = pgTable('cities', {
  code: text('code').primaryKey(),
  nameEn: text('name_en').notNull(),
  nameSq: text('name_sq').notNull(),
});

export const planVersionStatus = pgEnum('plan_version_status', ['draft', 'published', 'archived']);

export const planVersions = pgTable(
  'plan_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    version: integer('version').notNull(),
    maintenanceMode: maintenanceMode('maintenance_mode').notNull(),
    status: planVersionStatus('status').default('draft').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    billingIntervalMonths: integer('billing_interval_months').notNull(),
    basePriceCents: integer('base_price_cents').notNull(),
  },
  (table) => [
    uniqueIndex('plan_versions_code_version_unique').on(table.code, table.version),
    uniqueIndex('plan_versions_published_code_unique')
      .on(table.code)
      .where(sql`${table.status} = 'published'`),
    check('plan_versions_version_check', sql`${table.version} > 0`),
    check('plan_versions_billing_interval_check', sql`${table.billingIntervalMonths} > 0`),
    check('plan_versions_base_price_check', sql`${table.basePriceCents} >= 0`),
  ],
);

export const planSegments = pgTable(
  'plan_segments',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    segmentCode: text('segment_code')
      .notNull()
      .references(() => customerSegments.code),
  },
  (table) => [primaryKey({ columns: [table.planVersionId, table.segmentCode] })],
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
    emergencyOnly: boolean('emergency_only').default(false).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.planVersionId, table.categoryCode] }),
    check(
      'plan_category_coverage_emergency_check',
      sql`not ${table.emergencyOnly} or ${table.covered}`,
    ),
  ],
);

export const planItemCoverage = pgTable(
  'plan_item_coverage',
  {
    planVersionId: uuid('plan_version_id')
      .notNull()
      .references(() => planVersions.id, { onDelete: 'cascade' }),
    itemTypeId: text('item_type_id').notNull(),
    covered: boolean('covered').notNull(),
    emergencyOnly: boolean('emergency_only').default(false).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.planVersionId, table.itemTypeId] }),
    check(
      'plan_item_coverage_emergency_check',
      sql`not ${table.emergencyOnly} or ${table.covered}`,
    ),
  ],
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
    maxNodes: integer('max_nodes'),
    maxTechnicians: integer('max_technicians'),
    maxNodesPerSite: integer('max_nodes_per_site'),
    visitsPerSitePerYear: integer('visits_per_site_per_year'),
    registeredAcUnitsPerSite: integer('registered_ac_units_per_site'),
    acCleaningsPerSitePerYear: integer('ac_cleanings_per_site_per_year'),
  },
  (table) => [
    check('plan_limits_max_nodes_check', sql`${table.maxNodes} >= 0`),
    check('plan_limits_max_technicians_check', sql`${table.maxTechnicians} >= 0`),
    check('plan_limits_max_nodes_per_site_check', sql`${table.maxNodesPerSite} >= 0`),
    check('plan_limits_visits_check', sql`${table.visitsPerSitePerYear} >= 0`),
    check('plan_limits_registered_ac_units_check', sql`${table.registeredAcUnitsPerSite} >= 0`),
    check('plan_limits_ac_cleanings_check', sql`${table.acCleaningsPerSitePerYear} >= 0`),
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
    priceCents: integer('price_cents'),
    requiredCategoryCode: text('required_category_code'),
    segmentCodes: text('segment_codes').array().default([]).notNull(),
    extendsHours24x7: boolean('extends_hours_24x7').default(false).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.planVersionId, table.code] }),
    check('plan_add_ons_price_check', sql`${table.priceCents} >= 0`),
  ],
);
