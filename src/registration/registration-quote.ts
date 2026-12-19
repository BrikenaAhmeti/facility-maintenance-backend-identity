import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { registrationQuotes } from '../database/checkout-schema';
import type { RegistrationRequest, RegistrationSite } from '../database/identity-schema';
import { customerSegments } from '../database/plan-catalog-schema';
import { quotes } from '../database/quote-schema';
import { siteAddressKey } from '../site-address';

export async function acceptQuote(
  transaction: AccountTransaction,
  quoteId: string,
  email: string,
  sites: RegistrationSite[] | null,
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
  return quote;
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

export async function supportsCheckout(
  transaction: AccountTransaction,
  request: RegistrationRequest,
) {
  const accepted = await readRegistrationQuote(transaction, request.id);
  if (!accepted) return false;

  const { segmentCode, maintenanceMode, sites } = accepted.quote.snapshot;
  if (
    maintenanceMode !== request.maintenanceMode ||
    sites.some(({ scope }) => !scopesByType[request.organizationType].includes(scope))
  ) {
    return false;
  }
  const hasPrivateUnits = sites.some(({ scope }) => scope === 'building_with_units');
  if (
    (segmentCode === 'building_shared_only' && hasPrivateUnits) ||
    (segmentCode === 'building_with_units' && !hasPrivateUnits)
  ) {
    return false;
  }

  const [segment] = await transaction
    .select({ organizationType: customerSegments.organizationType })
    .from(customerSegments)
    .where(eq(customerSegments.code, segmentCode));
  return segment?.organizationType === request.organizationType;
}
