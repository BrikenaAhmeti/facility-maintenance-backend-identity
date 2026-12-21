import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { IdentityEvents } from '../src/auth/identity-events';
import { hashPassword } from '../src/auth/password-hash';
import { calendarDate, dateStart, shiftBillingDays } from '../src/billing/billing-calendar';
import { BillingConsumer } from '../src/billing/billing-consumer';
import { readSubscriptionSelection } from '../src/billing/subscription-selection';
import { workOrderCharges } from '../src/database/billing-usage-schema';
import {
  invoices,
  subscriptions,
  subscriptionChanges,
  subscriptionTerms,
} from '../src/database/checkout-schema';
import { Database } from '../src/database/database';
import { readDatabaseUrl } from '../src/database/database-url';
import { clientAccessRevisions, organizations, users } from '../src/database/identity-schema';
import { planVersions } from '../src/database/plan-catalog-schema';
import { seedDemoTerms } from '../src/database/seed-demo-terms';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
import { createApp } from '../src/main';
import type { EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { RedisClient } from '../src/shared/redis-client';

class BillingEventFixture extends BillingConsumer {
  deliver(event: EventEnvelope) {
    const subscription = this.subscriptions.find(
      ({ type, version }) => type === event.type && version === event.version,
    );
    assert.ok(subscription);
    return subscription.handle(event);
  }
}

type QuoteChange = typeof subscriptionChanges.$inferSelect & { invoiceId: string | null };

test(
  'invoices approved extras and applies subscription changes safely',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const url = new URL(readDatabaseUrl());
    const admin = new Pool({ connectionString: url.href });
    const name = 'identity_plan_changes_' + randomUUID().replaceAll('-', '');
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
    const [selfPlan] = await database
      .select()
      .from(planVersions)
      .where(eq(planVersions.code, 'team'));
    assert.ok(selfPlan);

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.DATABASE_URL = url.href;
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    process.env.API_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.NODE_ENV = 'test';
    const app = await createApp({ logger: false });
    try {
      context.mock.method(app.get(IdentityEvents), 'onApplicationBootstrap', () => {});
      context.mock.method(app.get(BillingConsumer), 'onModuleInit', () => {});
      const events = new BillingEventFixture(
        app.get(RabbitMqClient),
        app.get(RedisClient),
        'identity',
        app.get(Database),
      );
      await app.listen(0, '127.0.0.1');
      const base = (await app.getUrl()) + '/api/v1';

      async function token(userId: string, role: string, orgId: string | null) {
        return new SignJWT({ roles: [role], orgId })
          .setProtectedHeader({ alg: 'RS256' })
          .setSubject(userId)
          .setExpirationTime('5m')
          .sign(privateKey);
      }

      async function request<T = unknown>(
        accessToken: string,
        path: string,
        method = 'GET',
        status = 200,
        body?: object,
      ): Promise<T> {
        const response = await fetch(base + path, {
          method,
          headers: {
            Authorization: 'Bearer ' + accessToken,
            ...(body && { 'Content-Type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
        });
        const data: unknown = await response.json();
        assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
        return data as T;
      }

      async function event(type: string, producer: string, data: unknown) {
        return events.deliver({
          type,
          producer,
          version: 1,
          eventId: randomUUID(),
          occurredAt: new Date().toISOString(),
          data,
        });
      }

      const passwordHash = await hashPassword(randomUUID());
      const [staff] = await database
        .insert(users)
        .values({
          email: 'billing-reviewer@example.test',
          fullName: 'Billing Reviewer',
          role: 'platform_admin',
          status: 'active',
          passwordHash,
        })
        .returning();
      const platformToken = await token(staff.id, staff.role, null);
      const mainSite = {
        name: 'Original building',
        city: 'Tirana',
        address: '10 Park Street',
        scope: 'building_with_units' as const,
        coveredUnitCount: 10,
      };
      const extraSite = {
        name: 'Annex',
        city: 'Tirana',
        address: '20 Park Street',
        scope: 'common_areas' as const,
      };
      const today = dateStart(calendarDate(new Date()));

      async function client(coveredUnitCount = 10) {
        const [org] = await database
          .insert(organizations)
          .values({
            name: 'Test Building',
            type: 'building',
            maintenanceMode: 'managed',
            buildingName: mainSite.name,
            unitCount: 20,
          })
          .returning();
        const [owner] = await database
          .insert(users)
          .values({
            organizationId: org.id,
            email: randomUUID() + '@example.test',
            fullName: 'Client Owner',
            role: 'client_admin',
            status: 'active',
            passwordHash,
          })
          .returning();
        await database.transaction((transaction) =>
          seedDemoTerms(
            transaction,
            [
              {
                orgId: org.id,
                ownerEmail: owner.email,
                planCode: 'comfort',
                segmentCode: 'building_with_units',
                site: { ...mainSite, coveredUnitCount },
              },
            ],
            today,
          ),
        );
        const [subscription] = await database
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.organizationId, org.id));
        const selection = await readSubscriptionSelection(database, subscription);
        assert.ok(selection);
        const [invoice] = await database
          .select()
          .from(invoices)
          .where(eq(invoices.subscriptionId, subscription.id));
        const startsAt = shiftBillingDays(today, -11);
        const endsAt = shiftBillingDays(today, 19);
        await database
          .update(subscriptionTerms)
          .set({ startsAt, endsAt })
          .where(eq(subscriptionTerms.invoiceId, invoice.id));
        const accessToken = await token(owner.id, owner.role, org.id);
        const path = '/subscriptions/' + subscription.id;
        return { org, owner, accessToken, subscription, selection, invoice, path, endsAt };
      }

      async function usageFor(account: Awaited<ReturnType<typeof client>>) {
        const { org, subscription, selection } = account;
        const siteRef = selection.sites[0].ref;
        const [membership] = await database
          .select()
          .from(clientAccessRevisions)
          .where(eq(clientAccessRevisions.organizationId, org.id));
        const year = Number(
          new Intl.DateTimeFormat('en', { timeZone: 'Europe/Tirane', year: 'numeric' }).format(
            new Date(),
          ),
        );
        return {
          jobs: (revision: number, unresolvedJobs: number) =>
            event('WorkOrderSiteUsageChanged', 'maintenance', {
              clientId: org.id,
              siteRef,
              revision,
              year,
              membershipRevision: membership.revision,
              subscriptionId: subscription.id,
              planVersionId: subscription.planVersionId,
              siteOnPlan: true,
              includedVisitLimit: 4,
              consumedVisits: 0,
              consumedIncludedVisits: 0,
              reservedVisits: 0,
              reservedIncludedVisits: 0,
              unresolvedJobs,
            }),
          layout: (coveredUnits: number) => {
            const counts = { activeSites: 1, activeNodes: 15, registeredAcUnits: 0, coveredUnits };
            return event('LayoutUsageSnapshot', 'property', {
              clientId: org.id,
              ...counts,
              sites: [{ siteRef, city: 'Tirana', ...counts }],
            });
          },
        };
      }

      async function makeRenewalDue(invoiceId: string, changeId: string) {
        const renewal = shiftBillingDays(today, -1);
        await database
          .update(subscriptionTerms)
          .set({ endsAt: renewal })
          .where(eq(subscriptionTerms.invoiceId, invoiceId));
        await database
          .update(subscriptionChanges)
          .set({ termEndsAt: renewal })
          .where(eq(subscriptionChanges.id, changeId));
        return calendarDate(renewal);
      }

      const chargesType = 'WorkOrderChargesFinalized';
      await context.test(
        'deduplicates approved work-order charges and leaves the paid term alone',
        async () => {
          const { org, owner, accessToken, subscription, selection, path } = await client();
          const siteRef = selection.sites[0].ref;
          const workOrderId = randomUUID();
          const data = {
            workOrderId,
            siteRef,
            clientId: org.id,
            subscriptionId: subscription.id,
            estimateRevision: 2,
            approvedBy: owner.id,
            confirmedAt: new Date().toISOString(),
            currency: 'EUR',
            minutes: 75,
            includedMinutes: 60,
            excessMinutes: 15,
            parts: [{ name: 'Fuse', quantity: 1, unitPriceCents: 350 }],
            partsCents: 350,
            laborCents: 750,
            additionalVisitCents: 1500,
            totalCents: 2600,
          };
          await assert.rejects(event(chargesType, 'maintenance', { ...data, approvedBy: null }));
          await assert.rejects(event(chargesType, 'property', data));
          const before = await request(accessToken, path);
          await Promise.all([
            event(chargesType, 'maintenance', data),
            event(chargesType, 'maintenance', data),
          ]);
          await assert.rejects(event(chargesType, 'maintenance', { ...data, estimateRevision: 3 }));
          const [charge] = await database
            .select()
            .from(workOrderCharges)
            .where(eq(workOrderCharges.workOrderId, workOrderId));
          const details = await request(accessToken, '/invoices/' + charge.invoiceId);
          assert.partialDeepStrictEqual(details, {
            kind: 'work_order',
            status: 'pending',
            totalCents: 2600,
            term: null,
            lines: [
              { code: 'work_order_parts', unitPriceCents: 350 },
              { code: 'work_order_labor', unitPriceCents: 750 },
              { code: 'work_order_visit', unitPriceCents: 1500 },
            ],
          });
          assert.partialDeepStrictEqual(
            await request(accessToken, '/invoices/' + charge.invoiceId + '/retry', 'POST', 200, {
              testOutcome: 'success',
            }),
            { status: 'paid', totalCents: 2600 },
          );
          await event(chargesType, 'maintenance', data);
          const rows = await database
            .select()
            .from(invoices)
            .where(eq(invoices.subscriptionId, subscription.id));
          assert.equal(rows.length, 2);
          assert.deepEqual(await request(accessToken, path), before);
          assert.partialDeepStrictEqual(
            await request(accessToken, '/invoices/' + charge.invoiceId),
            { term: null, paidThrough: null },
          );
        },
      );

      await context.test(
        'rounds a site and unit increase once and applies it after payment',
        async () => {
          const { accessToken, path, subscription, selection } = await client();
          const quote = await request<QuoteChange>(
            accessToken,
            path + '/changes/quote',
            'POST',
            201,
            {
              sites: [{ ...mainSite, coveredUnitCount: 12 }, extraSite],
            },
          );
          assert.equal(quote.timing, 'payment');
          assert.deepEqual(quote.proration, {
            termDays: 30,
            remainingDays: 19,
            termDifferenceCents: 4400,
            prepaidDifferenceCents: 0,
            amountCents: 2787,
          });
          const accept = path + '/changes/' + quote.id + '/accept';
          const pending = await request<QuoteChange>(accessToken, accept, 'POST');
          assert.equal(pending.state, 'awaiting_payment');
          assert.ok(pending.invoiceId);
          assert.equal(
            (await request<QuoteChange>(accessToken, accept, 'POST')).invoiceId,
            pending.invoiceId,
          );
          assert.equal((await readSubscriptionSelection(database, subscription))?.sites.length, 1);
          const retry = '/invoices/' + pending.invoiceId + '/retry';
          await request(accessToken, retry, 'POST', 200, { testOutcome: 'decline' });
          assert.equal((await readSubscriptionSelection(database, subscription))?.sites.length, 1);
          await request(accessToken, retry, 'POST', 200, { testOutcome: 'success' });
          const changed = await readSubscriptionSelection(database, subscription);
          assert.equal(changed?.sites.length, 2);
          assert.equal(changed.sites[0].ref, selection.sites[0].ref);
          assert.equal(changed.pricing.snapshot.sites[0].coveredUnitCount, 12);
          assert.partialDeepStrictEqual(
            await request(accessToken, '/invoices/' + pending.invoiceId),
            { kind: 'plan_change', term: null },
          );
        },
      );

      await context.test(
        'blocks unknown usage, exceeded limits, open jobs and direct mode changes',
        async () => {
          const account = await client(12);
          const { org, accessToken, subscription, path, invoice, endsAt } = account;
          const changePath = path + '/changes/quote';
          const decrease = { sites: [mainSite] };
          assert.partialDeepStrictEqual(
            await request(accessToken, changePath, 'POST', 409, decrease),
            { code: 'PLAN_USAGE_UNKNOWN' },
          );
          assert.partialDeepStrictEqual(
            await request(platformToken, '/clients/' + org.id + '/mode', 'PATCH', 409, {
              maintenanceMode: 'self',
            }),
            { code: 'SUBSCRIPTION_CHANGE_REQUIRED' },
          );
          const { jobs: usage, layout } = await usageFor(account);
          await layout(11);
          await usage(1, 0);
          assert.partialDeepStrictEqual(
            await request(accessToken, changePath, 'POST', 409, decrease),
            { code: 'PLAN_LIMIT_EXCEEDED' },
          );
          await usage(3, 1);
          await usage(2, 0);
          assert.partialDeepStrictEqual(
            await request(accessToken, changePath, 'POST', 409, {
              ...decrease,
              planVersionId: selfPlan.id,
            }),
            { code: 'PLAN_OPEN_WORK_ORDERS' },
          );
          await usage(4, 0);
          const quote = await request<QuoteChange>(accessToken, changePath, 'POST', 201, {
            ...decrease,
            sites: [{ ...mainSite, coveredUnitCount: 11 }],
          });
          assert.equal(quote.timing, 'renewal');
          const scheduled = await request<QuoteChange>(
            accessToken,
            path + '/changes/' + quote.id + '/accept',
            'POST',
          );
          assert.equal(scheduled.state, 'scheduled');
          assert.equal(scheduled.invoiceId, null);
          assert.partialDeepStrictEqual(
            await request(accessToken, path + '/renew', 'POST', 409, {
              renewalOn: calendarDate(endsAt),
              testOutcome: 'success',
            }),
            { code: 'PLAN_CHANGE_RENEWAL_NOT_DUE' },
          );
          await usage(5, 1);
          const renewalOn = await makeRenewalDue(invoice.id, quote.id);
          assert.partialDeepStrictEqual(
            await request(accessToken, path + '/renew', 'POST', 200, {
              renewalOn,
              testOutcome: 'success',
            }),
            { status: 'paid', totalCents: 5700 },
          );
          assert.partialDeepStrictEqual(await request(accessToken, path + '/changes/' + quote.id), {
            state: 'blocked',
            blockedReason: 'PLAN_OPEN_WORK_ORDERS',
          });
          assert.equal(
            (await readSubscriptionSelection(database, subscription))?.pricing.snapshot.sites[0]
              .coveredUnitCount,
            12,
          );
        },
      );

      await context.test('switches mode only when the eligible renewal is paid', async () => {
        const account = await client();
        const { accessToken, org, path, subscription, invoice } = account;
        const { jobs, layout } = await usageFor(account);
        await jobs(1, 0);
        await layout(5);
        const quote = await request<QuoteChange>(
          accessToken,
          path + '/changes/quote',
          'POST',
          201,
          {
            planVersionId: selfPlan.id,
            sites: [mainSite],
          },
        );
        await request(accessToken, path + '/changes/' + quote.id + '/accept', 'POST');
        const organizationMode = async () => {
          const [client] = await database
            .select()
            .from(organizations)
            .where(eq(organizations.id, org.id));
          return client.maintenanceMode;
        };
        assert.equal(await organizationMode(), 'managed');
        const renewalOn = await makeRenewalDue(invoice.id, quote.id);
        assert.partialDeepStrictEqual(
          await request(accessToken, path + '/renew', 'POST', 200, {
            renewalOn,
            testOutcome: 'success',
          }),
          { status: 'paid', totalCents: 2900 },
        );
        assert.equal(await organizationMode(), 'self');
        const [updated] = await database
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.id, subscription.id));
        assert.equal(updated.planVersionId, selfPlan.id);
        assert.partialDeepStrictEqual(await request(accessToken, path + '/changes/' + quote.id), {
          state: 'applied',
        });
      });
    } finally {
      await app.close();
    }
  },
);
