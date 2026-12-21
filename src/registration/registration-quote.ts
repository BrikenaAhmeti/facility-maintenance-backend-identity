import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { AccountTransaction } from '../auth/account-store';
import { registrationQuotes, type billingPeriod } from '../database/checkout-schema';
import type { RegistrationRequest, RegistrationSite } from '../database/identity-schema';
import { customerSegments } from '../database/plan-catalog-schema';
import { quotes, type Quote } from '../database/quote-schema';
import { siteAddressKey } from '../site-address';

export async function readBuyerQuote(
  transaction: AccountTransaction,
  quoteId: string,
  email: string,
  now: Date,
) {
  const [quote] = await transaction
    .select()
    .from(quotes)
    .where(and(eq(quotes.id, quoteId), eq(quotes.buyerEmail, email)));
  if (!quote) {
    throw new NotFoundException({ code: 'QUOTE_NOT_FOUND', message: 'Quote not found' });
  }
  if (quote.expiresAt <= now) {
    throw new ConflictException({ code: 'QUOTE_EXPIRED', message: 'The quote has expired' });
  }

  return quote;
}

export function assertQuoteSites(quote: Quote, sites: RegistrationSite[] | null) {
  const quotedSites = new Map(
    quote.snapshot.sites.map((site) => [siteAddressKey(site), site.scope]),
  );
  if (
    !sites?.length ||
    sites.length !== quotedSites.size ||
    sites.some((site) => quotedSites.get(siteAddressKey(site)) !== site.scope)
  ) {
    throw new UnprocessableEntityException({
      code: 'QUOTE_SITES_MISMATCH',
      message: 'The service addresses and scopes must match the quote',
    });
  }
}

export function sitesFromQuote(quote: Quote): RegistrationSite[] {
  return quote.snapshot.sites.map(({ city, address, scope }) => ({
    ref: randomUUID(),
    name: Array.from(address).slice(0, 120).join(''),
    city,
    address,
    scope,
  }));
}

type BillingPeriod = (typeof billingPeriod.enumValues)[number];

export function quoteTotal(quote: Quote, period: BillingPeriod) {
  return period === 'annual' ? quote.annualTotalCents : quote.monthlyTotalCents;
}

export async function bindRegistrationQuote(
  transaction: AccountTransaction,
  registrationRequestId: string,
  quoteId: string,
  billingPeriod: BillingPeriod,
) {
  const [accepted] = await transaction
    .insert(registrationQuotes)
    .values({ registrationRequestId, quoteId, billingPeriod })
    .onConflictDoNothing({ target: registrationQuotes.quoteId })
    .returning({ quoteId: registrationQuotes.quoteId });
  if (!accepted) {
    throw new ConflictException({
      code: 'QUOTE_ALREADY_USED',
      message: 'This quote is already linked to a registration',
    });
  }
}

export async function readRegistrationQuote(
  transaction: AccountTransaction,
  registrationRequestId: string,
) {
  const accepted = await transaction
    .select({ quote: quotes, billingPeriod: registrationQuotes.billingPeriod })
    .from(registrationQuotes)
    .innerJoin(quotes, eq(quotes.id, registrationQuotes.quoteId))
    .where(eq(registrationQuotes.registrationRequestId, registrationRequestId));
  return accepted.at(0);
}

const scopesByType: Record<RegistrationRequest['organizationType'], RegistrationSite['scope'][]> = {
  private: ['home'],
  building: ['common_areas', 'building_with_units'],
  business: ['business'],
};

export function supportsSiteScopes(
  organizationType: RegistrationRequest['organizationType'],
  segmentCode: string,
  sites: Pick<RegistrationSite, 'scope'>[],
) {
  const hasPrivateUnits = sites.some(({ scope }) => scope === 'building_with_units');
  return (
    sites.every(({ scope }) => scopesByType[organizationType].includes(scope)) &&
    !(segmentCode === 'building_shared_only' && hasPrivateUnits) &&
    !(segmentCode === 'building_with_units' && !hasPrivateUnits)
  );
}

export async function supportsCheckout(
  transaction: AccountTransaction,
  request: RegistrationRequest,
) {
  const accepted = await readRegistrationQuote(transaction, request.id);
  if (!accepted || quoteTotal(accepted.quote, accepted.billingPeriod) <= 0) return false;

  const { segmentCode, maintenanceMode, sites } = accepted.quote.snapshot;
  if (
    maintenanceMode !== request.maintenanceMode ||
    !supportsSiteScopes(request.organizationType, segmentCode, sites)
  ) {
    return false;
  }

  const [segment] = await transaction
    .select({ organizationType: customerSegments.organizationType })
    .from(customerSegments)
    .where(eq(customerSegments.code, segmentCode));
  return segment?.organizationType === request.organizationType;
}
