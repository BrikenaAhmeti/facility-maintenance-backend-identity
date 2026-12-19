import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { calendarDate, dateStart, termEnd } from '../billing/billing-calendar';
import { queueClientSnapshots } from '../clients/client-snapshots';
import { readPlans, type CatalogTransaction } from '../plans/plan-store';
import type { QuoteSiteDto } from '../quotes/quote-dto';
import { priceQuote } from '../quotes/quote-pricing';
import { bindRegistrationQuote, sitesFromQuote } from '../registration/registration-quote';
import { invoices, subscriptions, subscriptionTerms } from './checkout-schema';
import { organizations, registrationRequests, users } from './identity-schema';
import { planVersions } from './plan-catalog-schema';
import { quotes } from './quote-schema';

export type DemoClient = {
  orgId: string;
  ownerEmail: string;
  planCode: string;
  segmentCode: string;
  site: QuoteSiteDto;
};

export async function seedDemoTerms(
  transaction: CatalogTransaction,
  clients: DemoClient[],
  now: Date,
) {
  const startsAt = dateStart(calendarDate(now));
  const endsAt = termEnd(startsAt, startsAt, 1);
  for (const { orgId, ownerEmail, planCode, segmentCode, site } of clients) {
    const [client] = await transaction
      .select()
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .for('update');
    const [existing] = await transaction
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.organizationId, orgId))
      .limit(1);
    if (existing) continue;
    const [owner] = await transaction
      .select()
      .from(users)
      .where(
        and(
          eq(users.email, ownerEmail),
          eq(users.organizationId, orgId),
          eq(users.role, 'client_admin'),
        ),
      );
    const [plan] = await readPlans(
      transaction,
      and(eq(planVersions.code, planCode), eq(planVersions.status, 'published')),
      segmentCode,
    );
    if (!client || !owner || !plan?.sitePricing) throw new Error('Demo client or plan missing');

    const priced = priceQuote({ ...plan, ...plan.sitePricing }, segmentCode, [site]);
    const [quote] = await transaction
      .insert(quotes)
      .values({
        ...priced,
        buyerEmail: owner.email,
        planVersionId: plan.id,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 30 * 60_000),
      })
      .returning();
    const registrationId = randomUUID();
    await transaction.insert(registrationRequests).values({
      id: registrationId,
      organizationName: client.name,
      organizationType: client.type,
      maintenanceMode: client.maintenanceMode,
      businessNumber: client.businessNumber,
      buildingName: client.buildingName,
      unitCount: client.unitCount,
      sites: sitesFromQuote(quote),
      email: owner.email,
      fullName: owner.fullName,
      phone: owner.phone,
      language: owner.language,
      status: 'approved',
      createdAt: now,
    });
    await bindRegistrationQuote(transaction, registrationId, quote.id, 'monthly');
    const [subscription] = await transaction
      .insert(subscriptions)
      .values({
        registrationRequestId: registrationId,
        organizationId: orgId,
        ownerId: owner.id,
        planVersionId: plan.id,
        billingPeriod: 'monthly',
        status: 'active',
        anchorAt: startsAt,
        demo: true,
      })
      .returning({ id: subscriptions.id });
    const [invoice] = await transaction
      .insert(invoices)
      .values({
        subscriptionId: subscription.id,
        sequence: 1,
        currency: 'EUR',
        totalCents: 0,
        status: 'paid',
      })
      .returning({ id: invoices.id });
    await transaction.insert(subscriptionTerms).values({ invoiceId: invoice.id, startsAt, endsAt });
    await queueClientSnapshots(transaction, orgId, now);
  }
}
