import { NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgInsertValue, PgTable } from 'drizzle-orm/pg-core';
import type { Database } from '../database/database';
import {
  planAddOns,
  planCategoryCoverage,
  planItemCoverage,
  planLimits,
  planSegments,
  planServiceHours,
  planSitePricing,
  planVersions,
} from '../database/plan-catalog-schema';

export const planAdmins = ['platform_admin'] as const;

export type CatalogTransaction = Pick<
  Database['client'],
  'delete' | 'execute' | 'insert' | 'select' | 'update'
>;
export type PlanVersion = typeof planVersions.$inferSelect;

export type PlanTerms = {
  segmentCodes?: string[];
  sitePricing?: Omit<typeof planSitePricing.$inferInsert, 'planVersionId'> | null;
  limits?: Omit<typeof planLimits.$inferInsert, 'planVersionId'> | null;
  categoryCoverage?: Omit<typeof planCategoryCoverage.$inferInsert, 'planVersionId'>[];
  itemCoverage?: Omit<typeof planItemCoverage.$inferInsert, 'planVersionId'>[];
  serviceHours?: Omit<typeof planServiceHours.$inferInsert, 'planVersionId'>[];
  addOns?: Omit<typeof planAddOns.$inferInsert, 'planVersionId'>[];
};

type PlanTable = PgTable & { planVersionId: AnyPgColumn };

async function replaceTerms<T extends PlanTable>(
  transaction: CatalogTransaction,
  table: T,
  id: string,
  rows: PgInsertValue<T>[],
) {
  await transaction.delete(table).where(eq(table.planVersionId, id));
  if (rows.length) await transaction.insert(table).values(rows);
}

export async function writePlanTerms(
  transaction: CatalogTransaction,
  id: string,
  terms: PlanTerms,
) {
  const {
    segmentCodes,
    sitePricing,
    limits,
    categoryCoverage,
    itemCoverage,
    serviceHours,
    addOns,
  } = terms;
  if (segmentCodes)
    await replaceTerms(
      transaction,
      planSegments,
      id,
      segmentCodes.map((segmentCode) => ({
        planVersionId: id,
        segmentCode,
      })),
    );
  if (sitePricing !== undefined)
    await replaceTerms(
      transaction,
      planSitePricing,
      id,
      sitePricing ? [{ planVersionId: id, ...sitePricing }] : [],
    );
  if (limits !== undefined)
    await replaceTerms(
      transaction,
      planLimits,
      id,
      limits ? [{ planVersionId: id, ...limits }] : [],
    );
  if (categoryCoverage)
    await replaceTerms(
      transaction,
      planCategoryCoverage,
      id,
      categoryCoverage.map((row) => ({ planVersionId: id, ...row })),
    );
  if (itemCoverage)
    await replaceTerms(
      transaction,
      planItemCoverage,
      id,
      itemCoverage.map((row) => ({ planVersionId: id, ...row })),
    );
  if (serviceHours)
    await replaceTerms(
      transaction,
      planServiceHours,
      id,
      serviceHours.map((row) => ({ planVersionId: id, ...row })),
    );
  if (addOns)
    await replaceTerms(
      transaction,
      planAddOns,
      id,
      addOns.map((row) => ({ planVersionId: id, ...row })),
    );
}

function versionTerms<T extends { planVersionId: string }>(rows: T[], id: string) {
  return rows.flatMap(({ planVersionId, ...fields }) => (planVersionId === id ? [fields] : []));
}

export async function readPlans(
  transaction: Pick<CatalogTransaction, 'select'>,
  filter?: SQL,
  segment?: string,
) {
  const versions = await transaction
    .select()
    .from(planVersions)
    .where(filter)
    .orderBy(asc(planVersions.code), desc(planVersions.version));
  if (!versions.length) return [];

  const ids = versions.map(({ id }) => id);
  const segments = await transaction
    .select()
    .from(planSegments)
    .where(inArray(planSegments.planVersionId, ids))
    .orderBy(planSegments.segmentCode);
  const pricing = await transaction
    .select()
    .from(planSitePricing)
    .where(inArray(planSitePricing.planVersionId, ids));
  const limits = await transaction
    .select()
    .from(planLimits)
    .where(inArray(planLimits.planVersionId, ids));
  const categories = await transaction
    .select()
    .from(planCategoryCoverage)
    .where(inArray(planCategoryCoverage.planVersionId, ids))
    .orderBy(planCategoryCoverage.categoryCode);
  const items = await transaction
    .select()
    .from(planItemCoverage)
    .where(inArray(planItemCoverage.planVersionId, ids))
    .orderBy(planItemCoverage.itemTypeId);
  const hours = await transaction
    .select()
    .from(planServiceHours)
    .where(inArray(planServiceHours.planVersionId, ids))
    .orderBy(planServiceHours.isoWeekday, planServiceHours.opensAt);
  const addOns = await transaction
    .select()
    .from(planAddOns)
    .where(inArray(planAddOns.planVersionId, ids))
    .orderBy(planAddOns.code);
  return versions.map((version) => ({
    ...version,
    domusCareDispatch: version.maintenanceMode === 'managed',
    segmentCodes: versionTerms(segments, version.id).map(({ segmentCode }) => segmentCode),
    sitePricing: versionTerms(pricing, version.id)[0] ?? null,
    limits: versionTerms(limits, version.id)[0] ?? null,
    categoryCoverage: versionTerms(categories, version.id),
    itemCoverage: versionTerms(items, version.id),
    serviceHours: versionTerms(hours, version.id),
    addOns: versionTerms(addOns, version.id).filter(
      ({ segmentCodes }) => !segment || !segmentCodes.length || segmentCodes.includes(segment),
    ),
  }));
}

export type PlanRecord = Awaited<ReturnType<typeof readPlans>>[number];

export async function readPlan(transaction: Pick<CatalogTransaction, 'select'>, id: string) {
  const [plan] = await readPlans(transaction, eq(planVersions.id, id));
  if (!plan) throw new NotFoundException('Plan version not found');
  return plan;
}

export async function lockPlanCode(transaction: CatalogTransaction, code: string) {
  await transaction.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'identity:plan:' + code}, 0))`,
  );
}

export async function latestPlanVersion(transaction: CatalogTransaction, code: string) {
  const [version] = await transaction
    .select()
    .from(planVersions)
    .where(eq(planVersions.code, code))
    .orderBy(desc(planVersions.version))
    .limit(1);
  return version;
}

export async function publishPlanVersion(transaction: CatalogTransaction, version: PlanVersion) {
  await transaction
    .update(planVersions)
    .set({ status: 'archived' })
    .where(and(eq(planVersions.code, version.code), eq(planVersions.status, 'published')));
  await transaction
    .update(planVersions)
    .set({ status: 'published', publishedAt: new Date() })
    .where(eq(planVersions.id, version.id));
}
