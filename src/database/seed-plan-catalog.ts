import {
  latestPlanVersion,
  lockPlanCode,
  publishPlanVersion,
  writePlanTerms,
  type CatalogTransaction,
  type PlanTerms,
} from '../plans/plan-store';
import { customerSegments, planSitePricing, planVersions } from './plan-catalog-schema';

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
> &
  PlanTerms & {
    sitePricing: Omit<typeof planSitePricing.$inferInsert, 'planVersionId'>;
  };

const emergencyCoverage = ['plumbing', 'electrical'].map((categoryCode) => ({
  categoryCode,
  covered: true,
  emergencyOnly: true,
}));
const repairCoverage = emergencyCoverage.map((row) => ({ ...row, emergencyOnly: false }));

function serviceHours(days: number, closesAt: string) {
  return Array.from({ length: days }, (_, day) => ({
    isoWeekday: day + 1,
    opensAt: '08:00:00',
    closesAt,
    timeZone: 'Europe/Tirane',
  }));
}

const dailyHours = serviceHours(7, '20:00:00');
const managedAddOns = [
  {
    code: 'heating',
    nameEn: 'Heating',
    nameSq: 'Ngrohje',
    requiredCategoryCode: 'hvac',
    priceCents: null,
  },
  {
    code: 'elevator',
    nameEn: 'Elevator',
    nameSq: 'Ashensor',
    requiredCategoryCode: 'elevator',
    segmentCodes: ['building_shared_only', 'building_with_units', 'business', 'university'],
    priceCents: null,
  },
];

const offers: Offer[] = [
  {
    code: 'start',
    name: 'Start',
    maintenanceMode: 'self',
    basePriceCents: 1200,
    sitePricing: { includedSites: 1, extraSitePriceCents: 600 },
    limits: { maxNodes: 100, maxTechnicians: 3 },
  },
  {
    code: 'team',
    name: 'Team',
    maintenanceMode: 'self',
    basePriceCents: 2900,
    sitePricing: { includedSites: 3, extraSitePriceCents: 800 },
    limits: { maxNodes: 600, maxTechnicians: 12 },
  },
  {
    code: 'campus',
    name: 'Campus',
    maintenanceMode: 'self',
    basePriceCents: 5900,
    sitePricing: { includedSites: 8, extraSitePriceCents: 1000 },
    limits: { maxNodes: 3000, maxTechnicians: 40 },
  },
  {
    code: 'essential',
    name: 'Essential',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sitePricing: { includedSites: 0, extraSitePriceCents: 1500 },
    limits: { maxNodesPerSite: 500, visitsPerSitePerYear: 2 },
    categoryCoverage: emergencyCoverage,
    serviceHours: serviceHours(5, '18:00:00'),
    addOns: managedAddOns,
  },
  {
    code: 'comfort',
    name: 'Comfort',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sitePricing: { includedSites: 0, extraSitePriceCents: 2500 },
    limits: { maxNodesPerSite: 500, visitsPerSitePerYear: 4 },
    categoryCoverage: repairCoverage,
    serviceHours: dailyHours,
    addOns: managedAddOns,
  },
  {
    code: 'plus',
    name: 'Plus',
    maintenanceMode: 'managed',
    basePriceCents: 0,
    sitePricing: { includedSites: 0, extraSitePriceCents: 3900 },
    limits: {
      maxNodesPerSite: 500,
      visitsPerSitePerYear: 6,
      registeredAcUnitsPerSite: 1,
      acCleaningsPerSitePerYear: 1,
    },
    categoryCoverage: repairCoverage,
    serviceHours: dailyHours,
    addOns: [
      ...managedAddOns,
      {
        code: '24-7',
        nameEn: '24/7 service',
        nameSq: 'Shërbim 24/7',
        priceCents: null,
        extendsHours24x7: true,
      },
    ],
  },
];

export async function seedPlanCatalog(transaction: CatalogTransaction) {
  await transaction
    .insert(customerSegments)
    .values(segments)
    .onConflictDoNothing({ target: customerSegments.code });
  const segmentCodes = segments.map(({ code }) => code);
  for (const { code, name, maintenanceMode, basePriceCents, ...terms } of offers) {
    await lockPlanCode(transaction, code);
    const latest = await latestPlanVersion(transaction, code);
    const legacyManaged =
      maintenanceMode === 'managed' &&
      latest?.version === 1 &&
      latest.maintenanceMode === 'managed' &&
      latest.status === 'published' &&
      latest.publishedAt === null;
    if (latest && !legacyManaged) continue;

    const [draft] = await transaction
      .insert(planVersions)
      .values({
        code,
        name,
        maintenanceMode,
        basePriceCents,
        billingIntervalMonths: 1,
        version: (latest?.version ?? 0) + 1,
      })
      .returning();
    await writePlanTerms(transaction, draft.id, { ...terms, segmentCodes });
    await publishPlanVersion(transaction, draft);
  }
}
