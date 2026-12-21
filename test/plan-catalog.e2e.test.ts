import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../src/auth/password-hash';
import { readDatabaseUrl } from '../src/database/database-url';
import { users } from '../src/database/identity-schema';
import {
  customerSegments,
  planLimits,
  planSitePricing,
  planVersions,
} from '../src/database/plan-catalog-schema';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
import { createApp } from '../src/main';
import type { PlanRecord } from '../src/plans/plan-store';

type PlanResponse = Omit<PlanRecord, 'publishedAt'> & { publishedAt: string | null };

test(
  'seeds the plan catalog and serves its active versions',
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

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.DATABASE_URL = url.href;
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    process.env.API_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
    process.env.RABBITMQ_URL ??= 'amqp://127.0.0.1:1';
    const passwordHash = await hashPassword(randomBytes(24).toString('base64url'));
    const actors = await database
      .insert(users)
      .values([
        {
          role: 'platform_admin',
          status: 'active',
          passwordHash,
          email: 'catalog-admin@example.test',
          fullName: 'Catalog Admin',
        },
        {
          role: 'dispatcher',
          status: 'active',
          passwordHash,
          email: 'catalog-dispatcher@example.test',
          fullName: 'Catalog Dispatcher',
        },
      ])
      .returning({ role: users.role, id: users.id });
    const tokens = new Map(
      await Promise.all(
        actors.map(
          async ({ role, id }) =>
            [
              role,
              await new SignJWT({ roles: [role] })
                .setProtectedHeader({ alg: 'RS256' })
                .setSubject(id)
                .setExpirationTime('5m')
                .sign(privateKey),
            ] as const,
        ),
      ),
    );
    const adminToken = tokens.get('platform_admin');
    const dispatcherToken = tokens.get('dispatcher');
    assert.ok(adminToken && dispatcherToken);

    const app = await createApp({ logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const base = (await app.getUrl()) + '/api/v1';

      async function request<T = unknown>(
        path: string,
        {
          method = 'GET',
          status = 200,
          token,
          body,
        }: {
          method?: string;
          status?: number;
          token?: string;
          body?: object;
        } = {},
      ) {
        const response = await fetch(base + path, {
          method,
          headers: {
            ...(token && { authorization: 'Bearer ' + token }),
            ...(body && { 'content-type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
        });
        const data: unknown = response.status === 204 ? null : await response.json();
        assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(data));
        return data as T;
      }

      await context.test(
        'serves managed entitlements and keeps self plans dispatch-free',
        async () => {
          const self = await request<PlanResponse[]>('/plans?mode=self&segment=university');
          assert.deepEqual(
            self.map(({ code }) => code),
            ['campus', 'start', 'team'],
          );
          for (const offer of self) {
            assert.equal(offer.domusCareDispatch, false);
            assert.deepEqual(offer.categoryCoverage, []);
            assert.deepEqual(offer.serviceHours, []);
            assert.deepEqual(offer.addOns, []);
          }

          const managed = await request<PlanResponse[]>(
            '/plans?mode=managed&segment=building_with_units',
          );
          assert.deepEqual(
            managed.map(({ code }) => code),
            ['comfort', 'essential', 'plus'],
          );
          for (const offer of managed) {
            const essential = offer.code === 'essential';
            const visits = essential ? 2 : offer.code === 'comfort' ? 4 : 6;
            assert.equal(offer.domusCareDispatch, true);
            assert.equal(offer.limits?.visitsPerSitePerYear, visits);
            assert.equal(offer.limits?.maxNodesPerSite, 500);
            assert.deepEqual(offer.categoryCoverage, [
              { categoryCode: 'electrical', covered: true, emergencyOnly: essential },
              { categoryCode: 'plumbing', covered: true, emergencyOnly: essential },
            ]);
            assert.deepEqual(
              offer.serviceHours,
              Array.from({ length: essential ? 5 : 7 }, (_, index) => ({
                isoWeekday: index + 1,
                opensAt: '08:00:00',
                closesAt: essential ? '18:00:00' : '20:00:00',
                timeZone: 'Europe/Tirane',
              })),
            );
            assert.equal(
              offer.addOns.find(({ code }) => code === 'heating')?.requiredCategoryCode,
              'hvac',
            );
            assert.equal(
              offer.addOns.find(({ code }) => code === 'elevator')?.requiredCategoryCode,
              'elevator',
            );
          }
          const plus = managed.find(({ code }) => code === 'plus');
          assert.equal(plus?.limits?.registeredAcUnitsPerSite, 1);
          assert.equal(plus?.limits?.acCleaningsPerSitePerYear, 1);
          assert.ok(
            plus?.addOns.some(({ code, extendsHours24x7 }) => code === '24-7' && extendsHours24x7),
          );
          const privateOffers = await request<PlanResponse[]>(
            '/plans?mode=managed&segment=private',
          );
          assert.ok(
            privateOffers.every(({ addOns }) => addOns.every(({ code }) => code !== 'elevator')),
          );
          assert.deepEqual(await request('/plans?segment=unknown'), []);
          await request('/plans?mode=invalid', { status: 400 });
        },
      );

      await context.test('limits catalog changes to platform admins', async () => {
        const city = { code: 'prishtina', nameEn: 'Pristina', nameSq: 'Prishtina' };
        await request('/cities', { body: city, method: 'POST', status: 401 });
        await request('/cities', {
          body: city,
          method: 'POST',
          status: 403,
          token: dispatcherToken,
        });
        await request('/cities', { body: city, method: 'POST', status: 201, token: adminToken });
        await request('/cities/prishtina', {
          body: { nameEn: 'Prishtina' },
          method: 'PATCH',
          token: adminToken,
        });
        assert.deepEqual(await request('/cities'), [{ ...city, nameEn: 'Prishtina' }]);

        const segment = {
          code: 'office',
          nameEn: 'Office',
          nameSq: 'Zyrë',
          organizationType: 'business',
        };
        await request('/segments', {
          body: segment,
          method: 'POST',
          status: 201,
          token: adminToken,
        });
        await request('/segments/office', {
          body: { nameEn: 'Office building' },
          method: 'PATCH',
          token: adminToken,
        });
        const entries = await request<(typeof segment)[]>('/segments');
        assert.deepEqual(
          entries.find(({ code }) => code === 'office'),
          { ...segment, nameEn: 'Office building' },
        );
      });

      await context.test('publishes immutable versions and retains retired offers', async () => {
        const draftInput = {
          code: 'office-service',
          name: 'Office service',
          maintenanceMode: 'managed',
          basePriceCents: 0,
          segmentCodes: ['office'],
          sitePricing: { includedSites: 0, extraSitePriceCents: 2600 },
        };
        await request('/plans', {
          method: 'POST',
          status: 403,
          body: draftInput,
          token: dispatcherToken,
        });
        await request('/plans/versions', { status: 403, token: dispatcherToken });
        const createDraft = (body: object) =>
          request<PlanResponse>('/plans', {
            method: 'POST',
            status: 201,
            body,
            token: adminToken,
          });
        const listOffice = () => request<PlanResponse[]>('/plans?mode=managed&segment=office');
        const draft = await createDraft(draftInput);
        assert.equal(draft.status, 'draft');
        assert.deepEqual(await listOffice(), []);
        const original = await request<PlanResponse>('/plans/' + draft.id, {
          method: 'PATCH',
          body: { name: 'Office care' },
          token: adminToken,
        });
        const publish = (id: string) =>
          request<PlanResponse>('/plans/' + id + '/publish', {
            method: 'POST',
            token: adminToken,
          });
        await publish(draft.id);
        assert.deepEqual(
          (await listOffice()).map(({ id }) => id),
          [draft.id],
        );
        assert.deepEqual(await request('/plans?mode=self&segment=office'), []);
        await request('/plans/' + draft.id, {
          method: 'PATCH',
          status: 409,
          body: { name: 'Changed offer' },
          token: adminToken,
        });
        await request('/plans/' + draft.id, { method: 'DELETE', status: 409, token: adminToken });

        const next = await createDraft({ ...draftInput, name: 'Office care updated' });
        assert.equal(next.version, 2);
        await publish(next.id);
        assert.deepEqual(
          (await listOffice()).map(({ id }) => id),
          [next.id],
        );
        const retired = await request<PlanResponse>('/plans/versions/' + draft.id, {
          token: adminToken,
        });
        assert.equal(retired.status, 'archived');
        assert.equal(retired.name, original.name);
        assert.deepEqual(retired.sitePricing, original.sitePricing);
        await request('/plans/' + draft.id, { method: 'DELETE', status: 409, token: adminToken });
        await request('/plans/' + next.id + '/archive', { method: 'POST', token: adminToken });
        assert.deepEqual(await listOffice(), []);

        const unused = await createDraft({
          ...draftInput,
          code: 'office-self',
          maintenanceMode: 'self',
          categoryCoverage: [{ categoryCode: 'plumbing', covered: true }],
        });
        const failure = await request<{ code: string }>('/plans/' + unused.id + '/publish', {
          method: 'POST',
          status: 422,
          token: adminToken,
        });
        assert.equal(failure.code, 'SELF_PLAN_DISPATCH_NOT_ALLOWED');
        await request('/plans/' + unused.id, { method: 'DELETE', status: 204, token: adminToken });
        await request('/plans/versions/' + unused.id, { status: 404, token: adminToken });

        const [essential] = await database
          .select()
          .from(planVersions)
          .where(eq(planVersions.code, 'essential'));
        await request('/plans/' + essential.id + '/archive', { method: 'POST', token: adminToken });
        await database.transaction(seedPlanCatalog);
        const afterReseed = await request<PlanResponse[]>('/plans?mode=managed');
        assert.ok(afterReseed.every(({ code }) => code !== 'essential'));
      });
    } finally {
      await app.close();
    }
  },
);
