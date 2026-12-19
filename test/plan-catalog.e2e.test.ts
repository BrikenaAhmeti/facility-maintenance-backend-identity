import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { readDatabaseUrl } from '../src/database/database-url';
import {
  customerSegments,
  planLimits,
  planSitePricing,
  planVersions,
} from '../src/database/plan-catalog-schema';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';

test(
  'seeds six monthly offers and preserves their versions on a second run',
  { skip: process.env.E2E_USE_SERVICES !== 'true' },
  async (context) => {
    const name = 'identity_plans_' + randomBytes(8).toString('hex');
    const url = new URL(readDatabaseUrl());
    const admin = new Pool({ connectionString: url.href });
    url.pathname = '/' + name;
    const pool = new Pool({ connectionString: url.href });
    const database = drizzle(pool);
    let created = false;
    context.after(async () => {
      try {
        await pool.end();
        if (created) await admin.query('DROP DATABASE ' + name);
      } finally {
        await admin.end();
      }
    });
    await admin.query('CREATE DATABASE ' + name);
    created = true;

    await migrate(database, { migrationsFolder: 'migrations' });
    const readOffers = () =>
      database
        .select({
          id: planVersions.id,
          code: planVersions.code,
          name: planVersions.name,
          mode: planVersions.maintenanceMode,
          version: planVersions.version,
          months: planVersions.billingIntervalMonths,
          basePrice: planVersions.basePriceCents,
          sites: planSitePricing.includedSites,
          extraSite: planSitePricing.extraSitePriceCents,
          nodes: planLimits.maxNodes,
          technicians: planLimits.maxTechnicians,
        })
        .from(planVersions)
        .leftJoin(planSitePricing, eq(planVersions.id, planSitePricing.planVersionId))
        .leftJoin(planLimits, eq(planVersions.id, planLimits.planVersionId))
        .orderBy(planVersions.code);

    await database.transaction(seedPlanCatalog);
    const first = await readOffers();
    assert.deepEqual(
      first.map(
        ({
          code,
          name,
          mode,
          version,
          months,
          basePrice,
          sites,
          nodes,
          technicians,
          extraSite,
        }) => [code, name, mode, version, months, basePrice, sites, nodes, technicians, extraSite],
      ),
      [
        ['campus', 'Campus', 'self', 1, 1, 5900, 8, 3000, 40, 1000],
        ['comfort', 'Comfort', 'managed', 1, 1, 0, 0, null, null, 2500],
        ['essential', 'Essential', 'managed', 1, 1, 0, 0, null, null, 1500],
        ['plus', 'Plus', 'managed', 1, 1, 0, 0, null, null, 3900],
        ['start', 'Start', 'self', 1, 1, 1200, 1, 100, 3, 600],
        ['team', 'Team', 'self', 1, 1, 2900, 3, 600, 12, 800],
      ],
    );
    const segments = await database.select().from(customerSegments).orderBy(customerSegments.code);
    assert.deepEqual(
      segments.map(({ code, organizationType }) => [code, organizationType]),
      [
        ['building_shared_only', 'building'],
        ['building_with_units', 'building'],
        ['business', 'business'],
        ['private', 'private'],
        ['university', 'business'],
      ],
    );
    assert.ok(segments.every(({ nameEn, nameSq }) => nameEn.trim() && nameSq.trim()));

    await database.transaction(seedPlanCatalog);
    assert.deepEqual(await readOffers(), first);
    assert.deepEqual(
      await database.select().from(customerSegments).orderBy(customerSegments.code),
      segments,
    );
  },
);
