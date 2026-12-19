import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from './database';
import { customerSegments, planLimits, planSitePricing, planVersions } from './plan-catalog-schema';

const segments = [
  {
    code: 'private',
    organizationType: 'private',
    nameEn: 'Private home',
    nameSq: 'Shtëpi private',
  },
  {
    code: 'building_shared_only',
    organizationType: 'building',
    nameEn: 'Building with shared areas only',
    nameSq: 'Ndërtesë vetëm me hapësira të përbashkëta',
  },
  {
    code: 'building_with_units',
    organizationType: 'building',
    nameEn: 'Building with private units',
    nameSq: 'Ndërtesë me njësi private',
  },
  { code: 'business', organizationType: 'business', nameEn: 'Business', nameSq: 'Biznes' },
  { code: 'university', organizationType: 'business', nameEn: 'University', nameSq: 'Universitet' },
] satisfies (typeof customerSegments.$inferInsert)[];

type Offer = Pick<
  typeof planVersions.$inferInsert,
  'code' | 'name' | 'maintenanceMode' | 'basePriceCents'
> & {
  sites: Omit<typeof planSitePricing.$inferInsert, 'planVersionId'>;
  limits?: Omit<typeof planLimits.$inferInsert, 'planVersionId'>;
};

const offers: Offer[] = [
  {
    code: 'start',
    name: 'Start',
    maintenanceMode: 'self',
    basePriceCents: 1200,
    sites: { includedSites: 1, extraSitePriceCents: 600 },
    limits: { maxNodes: 100, maxTechnicians: 3 },
  },
  {
    code: 'team',
    name: 'Team',
    maintenanceMode: 'self',
    basePriceCents: 2900,
    sites: { includedSites: 3, extraSitePriceCents: 800 },
    limits: { maxNodes: 600, maxTechnicians: 12 },
  },
  {
    code: 'campus',
    name: 'Campus',
    maintenanceMode: 'self',
    basePriceCents: 5900,
    sites: { includedSites: 8, extraSitePriceCents: 1000 },
    limits: { maxNodes: 3000, maxTechnicians: 40 },
  },
  {
    code: 'essential',
    name: 'Essential',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sites: { includedSites: 0, extraSitePriceCents: 1500 },
  },
  {
    code: 'comfort',
    name: 'Comfort',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sites: { includedSites: 0, extraSitePriceCents: 2500 },
  },
  {
    code: 'plus',
    name: 'Plus',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sites: { includedSites: 0, extraSitePriceCents: 3900 },
  },
];

export async function seedPlanCatalog(transaction: Pick<Database['client'], 'insert' | 'select'>) {
  const version = 1;
  await transaction
    .insert(customerSegments)
    .values(segments)
    .onConflictDoNothing({ target: customerSegments.code });
  await transaction
    .insert(planVersions)
    .values(
      offers.map(({ code, name, maintenanceMode, basePriceCents }) => ({
        code,
        name,
        maintenanceMode,
        basePriceCents,
        version,
        billingIntervalMonths: 1,
      })),
    )
    .onConflictDoNothing({ target: [planVersions.code, planVersions.version] });

  const versions = await transaction
    .select({ code: planVersions.code, id: planVersions.id })
    .from(planVersions)
    .where(
      and(
        eq(planVersions.version, version),
        inArray(
          planVersions.code,
          offers.map(({ code }) => code),
        ),
      ),
    );
  const versionIds = new Map(versions.map(({ code, id }) => [code, id]));
  const sitePrices: (typeof planSitePricing.$inferInsert)[] = [];
  const limits: (typeof planLimits.$inferInsert)[] = [];
  for (const offer of offers) {
    const planVersionId = versionIds.get(offer.code);
    if (!planVersionId) throw new Error(`Missing plan version for ${offer.code}`);
    sitePrices.push({ planVersionId, ...offer.sites });
    if (offer.limits) limits.push({ planVersionId, ...offer.limits });
  }

  await transaction
    .insert(planSitePricing)
    .values(sitePrices)
    .onConflictDoNothing({ target: planSitePricing.planVersionId });
  await transaction
    .insert(planLimits)
    .values(limits)
    .onConflictDoNothing({ target: planLimits.planVersionId });
}
