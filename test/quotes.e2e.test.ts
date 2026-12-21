import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { readDatabaseUrl } from '../src/database/database-url';
import { planVersions } from '../src/database/plan-catalog-schema';
import { quotes, type Quote } from '../src/database/quote-schema';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
import { createApp } from '../src/main';

type QuoteResponse = Omit<Quote, 'createdAt' | 'expiresAt'> & {
  createdAt: string;
  expiresAt: string;
};

test(
  'prices published plans and holds buyer-bound quotes',
  { skip: process.env.E2E_USE_SERVICES !== 'true' },
  async (context) => {
    const url = new URL(readDatabaseUrl());
    const admin = new Pool({ connectionString: url.href });
    const name = 'identity_quotes_' + randomBytes(8).toString('hex');
    url.pathname = '/' + name;
    const pool = new Pool({ connectionString: url.href });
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

    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: 'migrations' });
    await database.transaction(seedPlanCatalog);
    const versions = await database.select().from(planVersions);
    const comfort = versions.find(({ code }) => code === 'comfort');
    const plus = versions.find(({ code }) => code === 'plus');
    const start = versions.find(({ code }) => code === 'start');
    assert.ok(comfort && plus && start);

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.DATABASE_URL = url.href;
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    process.env.API_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
    process.env.RABBITMQ_URL ??= 'amqp://127.0.0.1:1';

    const app = await createApp({ logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const endpoint = (await app.getUrl()) + '/api/v1/quotes';
      const buyerEmail = 'buyer@example.test';
      const city = 'Prishtina';
      const smallSite = {
        city,
        address: 'Rruga 1',
        scope: 'business',
        staffCount: 20,
        extras: { urgent: true },
      };
      const comfortRequest = {
        buyerEmail,
        planVersionId: comfort.id,
        segmentCode: 'business',
        sites: [smallSite, { ...smallSite, address: 'Rruga 2' }],
      };

      async function createQuote<T = QuoteResponse>(body: object, status = 201) {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const result: unknown = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        if (status === 201) assert.equal(response.headers.get('cache-control'), 'no-store');
        return result as T;
      }

      await context.test(
        'quotes two small Comfort addresses with urgent at €74 monthly and €740 annually',
        async () => {
          const quote = await createQuote({
            ...comfortRequest,
            buyerEmail: ' BUYER@Example.Test ',
          });
          assert.equal(quote.monthlyTotalCents, 7400);
          assert.equal(quote.annualTotalCents, 74000);
          assert.equal(quote.snapshot.currency, 'EUR');
          assert.equal(quote.planVersionId, comfort.id);
          assert.equal(quote.snapshot.planVersion, comfort.version);
          assert.equal(quote.buyerEmail, buyerEmail);
          assert.equal(Date.parse(quote.expiresAt) - Date.parse(quote.createdAt), 30 * 60_000);
          assert.deepEqual(
            quote.snapshot.sites.map(
              ({
                address,
                city,
                planPriceCents,
                siteSurchargeCents,
                extras,
                monthlyTotalCents,
              }) => ({
                address,
                city,
                planPriceCents,
                siteSurchargeCents,
                extras,
                monthlyTotalCents,
              }),
            ),
            ['Rruga 1', 'Rruga 2'].map((address) => ({
              address,
              city,
              planPriceCents: 2500,
              siteSurchargeCents: 600,
              extras: [{ code: 'urgent', quantity: 1, unitPriceCents: 600 }],
              monthlyTotalCents: 3700,
            })),
          );

          const [saved] = await database.select().from(quotes).where(eq(quotes.id, quote.id));
          assert.deepEqual(
            {
              ...saved,
              createdAt: saved.createdAt.toISOString(),
              expiresAt: saved.expiresAt.toISOString(),
            },
            quote,
          );
          await createQuote(
            { ...comfortRequest, buyerEmail: 'other@example.test', id: quote.id },
            400,
          );
          const [original] = await database.select().from(quotes).where(eq(quotes.id, quote.id));
          assert.equal(original.buyerEmail, buyerEmail);
        },
      );

      await context.test(
        'uses the self site allowance and prices managed tiers and extras',
        async () => {
          const self = await createQuote({
            ...comfortRequest,
            planVersionId: start.id,
            segmentCode: 'private',
            sites: ['Rruga 1', 'Rruga 2', 'Rruga 3'].map((address) => ({
              city,
              address,
              scope: 'home',
            })),
          });
          assert.equal(self.monthlyTotalCents, 2400);
          assert.equal(self.annualTotalCents, 24000);
          assert.deepEqual(
            self.snapshot.sites.map(({ planPriceCents }) => planPriceCents),
            [0, 600, 600],
          );

          const managed = await createQuote({
            ...comfortRequest,
            planVersionId: plus.id,
            sites: [
              { city, address: '1', scope: 'home' },
              { city, address: '2', scope: 'common_areas' },
              { city, address: '3', scope: 'building_with_units', coveredUnitCount: 10 },
              {
                city,
                address: '4',
                scope: 'building_with_units',
                coveredUnitCount: 12,
                extras: {
                  elevatorCoordination: true,
                  heating: true,
                  extraAcUnits: 2,
                  roundTheClock: true,
                },
              },
              ...[20, 21, 100, 101].map((staffCount) => ({
                city,
                address: 'Office ' + staffCount,
                scope: 'business',
                staffCount,
              })),
            ],
          });
          assert.deepEqual(
            managed.snapshot.sites.map(({ siteSurchargeCents }) => siteSurchargeCents),
            [0, 1500, 2800, 3200, 600, 1600, 1600, 3000],
          );
          const building = managed.snapshot.sites[3];
          assert.equal(building.monthlyTotalCents, 10500);
          assert.deepEqual(building.extras, [
            { code: 'elevator_coordination', quantity: 1, unitPriceCents: 800 },
            { code: 'heating', quantity: 1, unitPriceCents: 500 },
            { code: 'extra_ac', quantity: 2, unitPriceCents: 300 },
            { code: 'round_the_clock', quantity: 1, unitPriceCents: 1500 },
          ]);
          assert.equal(managed.annualTotalCents, 10 * managed.monthlyTotalCents);
        },
      );

      await context.test(
        'rejects forged amounts, duplicate addresses and incompatible extras',
        async () => {
          await createQuote({ ...comfortRequest, monthlyTotalCents: 1, annualTotalCents: 10 }, 400);
          await createQuote(
            { ...comfortRequest, sites: [{ ...smallSite, planPriceCents: 1 }] },
            400,
          );
          const duplicate = await createQuote<{ code: string }>(
            {
              ...comfortRequest,
              sites: [smallSite, { ...smallSite, city: ' PRISHTINA ', address: ' rruga   1 ' }],
            },
            422,
          );
          assert.equal(duplicate.code, 'QUOTE_DUPLICATE_ADDRESS');

          const missingStaff = await createQuote<{ code: string }>(
            {
              ...comfortRequest,
              sites: [{ city, address: 'Office', scope: 'business' }],
            },
            422,
          );
          assert.equal(missingStaff.code, 'QUOTE_SITE_DETAILS_INVALID');

          const incompatible = [
            { planVersionId: comfort.id, extras: { roundTheClock: true } },
            { planVersionId: comfort.id, extras: { extraAcUnits: 1 } },
            { planVersionId: comfort.id, extras: { elevatorCoordination: true } },
            { planVersionId: plus.id, extras: { urgent: true, roundTheClock: true } },
            { planVersionId: start.id, extras: { heating: true } },
          ];
          for (const { planVersionId, extras } of incompatible) {
            const failure = await createQuote<{ code: string }>(
              {
                ...comfortRequest,
                planVersionId,
                sites: [{ ...smallSite, extras }],
              },
              422,
            );
            assert.equal(failure.code, 'QUOTE_EXTRA_INCOMPATIBLE');
          }
        },
      );

      await context.test(
        'rejects unavailable plans and preserves prior snapshots after retirement',
        async () => {
          const unavailable = await createQuote<{ code: string }>(
            {
              ...comfortRequest,
              segmentCode: 'unknown',
            },
            404,
          );
          assert.equal(unavailable.code, 'QUOTE_PLAN_NOT_AVAILABLE');
          const quote = await createQuote(comfortRequest);
          await database
            .update(planVersions)
            .set({ status: 'archived' })
            .where(eq(planVersions.id, comfort.id));
          const retired = await createQuote<{ code: string }>(comfortRequest, 404);
          assert.equal(retired.code, 'QUOTE_PLAN_NOT_AVAILABLE');
          const [saved] = await database.select().from(quotes).where(eq(quotes.id, quote.id));
          assert.deepEqual(saved.snapshot, quote.snapshot);
          assert.equal(saved.monthlyTotalCents, 7400);
        },
      );
    } finally {
      await app.close();
    }
  },
);
