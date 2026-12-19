import { UnprocessableEntityException } from '@nestjs/common';
import type { QuoteExtra, QuoteSite, QuoteSnapshot } from '../database/quote-schema';
import { siteAddressKey } from '../site-address';
import type { QuoteSiteDto } from './quote-dto';

type AddOn = { code: string; extendsHours24x7: boolean };

export type QuotePlan = {
  code: string;
  name: string;
  version: number;
  maintenanceMode: QuoteSnapshot['maintenanceMode'];
  basePriceCents: number;
  includedSites: number;
  extraSitePriceCents: number;
  addOns: AddOn[];
};

function invalidSite(message: string): never {
  throw new UnprocessableEntityException({ code: 'QUOTE_SITE_DETAILS_INVALID', message });
}

function incompatibleExtra(message: string): never {
  throw new UnprocessableEntityException({ code: 'QUOTE_EXTRA_INCOMPATIBLE', message });
}

function siteSurcharge({ scope, coveredUnitCount, staffCount }: QuoteSiteDto, managed: boolean) {
  if (coveredUnitCount !== undefined && scope !== 'building_with_units') {
    invalidSite('Covered unit count applies only to buildings with units');
  }
  if (staffCount !== undefined && scope !== 'business') {
    invalidSite('Staff count applies only to business sites');
  }
  if (!managed) return 0;

  switch (scope) {
    case 'home':
      return 0;
    case 'common_areas':
      return 1500;
    case 'building_with_units':
      if (coveredUnitCount === undefined)
        invalidSite('Covered unit count is required for this site');
      return 2800 + Math.max(0, coveredUnitCount - 10) * 200;
    case 'business':
      if (staffCount === undefined) invalidSite('Staff count is required for this site');
      if (staffCount <= 20) return 600;
      if (staffCount <= 100) return 1600;
      return 3000;
  }
}

function siteExtras(plan: QuotePlan, { scope, extras }: QuoteSiteDto): QuoteExtra[] {
  const { elevatorCoordination, heating, extraAcUnits = 0, urgent, roundTheClock } = extras ?? {};
  if (!elevatorCoordination && !heating && !extraAcUnits && !urgent && !roundTheClock) return [];
  if (plan.maintenanceMode === 'self') incompatibleExtra('Service extras require a managed plan');
  if (urgent && roundTheClock)
    incompatibleExtra('Round-the-clock service already includes urgent service');
  if (extraAcUnits && plan.code !== 'plus') incompatibleExtra('Extra AC units require Plus');
  if (
    roundTheClock &&
    (plan.code !== 'plus' || !plan.addOns.some(({ extendsHours24x7 }) => extendsHours24x7))
  ) {
    incompatibleExtra('Round-the-clock service requires an eligible Plus offer');
  }

  const building = scope === 'common_areas' || scope === 'building_with_units';
  if (elevatorCoordination && (!building || !plan.addOns.some(({ code }) => code === 'elevator'))) {
    incompatibleExtra('Elevator coordination requires an eligible building site');
  }
  if (heating && !plan.addOns.some(({ code }) => code === 'heating')) {
    incompatibleExtra('Heating is unavailable for this offer and segment');
  }

  const charges: QuoteExtra[] = [];
  if (elevatorCoordination)
    charges.push({ code: 'elevator_coordination', quantity: 1, unitPriceCents: 800 });
  if (heating) charges.push({ code: 'heating', quantity: 1, unitPriceCents: 500 });
  if (extraAcUnits) charges.push({ code: 'extra_ac', quantity: extraAcUnits, unitPriceCents: 300 });
  if (urgent) charges.push({ code: 'urgent', quantity: 1, unitPriceCents: 600 });
  if (roundTheClock) charges.push({ code: 'round_the_clock', quantity: 1, unitPriceCents: 1500 });
  return charges;
}

export function priceQuote(plan: QuotePlan, segmentCode: string, sites: QuoteSiteDto[]) {
  if (new Set(sites.map(siteAddressKey)).size !== sites.length) {
    throw new UnprocessableEntityException({
      code: 'QUOTE_DUPLICATE_ADDRESS',
      message: 'Each site must have a different address',
    });
  }

  const pricedSites = sites.map((site, index): QuoteSite => {
    const { city, address, scope, coveredUnitCount, staffCount } = site;
    const planPriceCents = index < plan.includedSites ? 0 : plan.extraSitePriceCents;
    const siteSurchargeCents = siteSurcharge(site, plan.maintenanceMode === 'managed');
    const extras = siteExtras(plan, site);
    const extrasCents = extras.reduce(
      (total, { quantity, unitPriceCents }) => total + quantity * unitPriceCents,
      0,
    );
    return {
      city,
      address,
      scope,
      ...(coveredUnitCount !== undefined && { coveredUnitCount }),
      ...(staffCount !== undefined && { staffCount }),
      planPriceCents,
      siteSurchargeCents,
      extras,
      monthlyTotalCents: planPriceCents + siteSurchargeCents + extrasCents,
    };
  });
  const monthlyTotalCents = pricedSites.reduce(
    (total, site) => total + site.monthlyTotalCents,
    plan.basePriceCents,
  );
  const annualTotalCents = monthlyTotalCents * 10;
  if (annualTotalCents > 2_147_483_647) {
    throw new UnprocessableEntityException({
      code: 'QUOTE_TOTAL_TOO_LARGE',
      message: 'Quote total exceeds the supported amount',
    });
  }

  const snapshot: QuoteSnapshot = {
    currency: 'EUR',
    planCode: plan.code,
    planName: plan.name,
    planVersion: plan.version,
    maintenanceMode: plan.maintenanceMode,
    segmentCode,
    basePriceCents: plan.basePriceCents,
    sites: pricedSites,
  };
  return { snapshot, monthlyTotalCents, annualTotalCents };
}
