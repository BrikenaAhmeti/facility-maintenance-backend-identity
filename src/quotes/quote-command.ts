import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq } from 'drizzle-orm';
import { Database } from '../database/database';
import {
  planAddOns,
  planSegments,
  planSitePricing,
  planVersions,
} from '../database/plan-catalog-schema';
import { quotes, type Quote } from '../database/quote-schema';
import type { CreateQuoteDto } from './quote-dto';
import { priceQuote } from './quote-pricing';

const quoteLifetimeMs = 30 * 60_000;

export class CreateQuoteCommand extends Command<Quote> {
  constructor(readonly input: CreateQuoteDto) {
    super();
  }
}

@CommandHandler(CreateQuoteCommand)
export class CreateQuoteHandler implements ICommandHandler<CreateQuoteCommand> {
  constructor(private readonly database: Database) {}

  execute({ input: { planVersionId, buyerEmail, segmentCode, sites } }: CreateQuoteCommand) {
    return this.database.client.transaction(async (transaction) => {
      const [plan] = await transaction
        .select({
          code: planVersions.code,
          name: planVersions.name,
          version: planVersions.version,
          maintenanceMode: planVersions.maintenanceMode,
          billingIntervalMonths: planVersions.billingIntervalMonths,
          basePriceCents: planVersions.basePriceCents,
          includedSites: planSitePricing.includedSites,
          extraSitePriceCents: planSitePricing.extraSitePriceCents,
        })
        .from(planVersions)
        .innerJoin(planSitePricing, eq(planVersions.id, planSitePricing.planVersionId))
        .innerJoin(
          planSegments,
          and(
            eq(planVersions.id, planSegments.planVersionId),
            eq(planSegments.segmentCode, segmentCode),
          ),
        )
        .where(and(eq(planVersions.id, planVersionId), eq(planVersions.status, 'published')))
        .for('share', { of: planVersions });
      if (!plan) {
        throw new NotFoundException({
          code: 'QUOTE_PLAN_NOT_AVAILABLE',
          message: 'Published plan not found for this segment',
        });
      }
      if (plan.billingIntervalMonths !== 1) {
        throw new UnprocessableEntityException({
          code: 'QUOTE_PLAN_BILLING_INTERVAL',
          message: 'This quote requires a monthly plan',
        });
      }

      const addOns =
        plan.maintenanceMode === 'managed'
          ? await transaction
              .select({
                code: planAddOns.code,
                extendsHours24x7: planAddOns.extendsHours24x7,
                segmentCodes: planAddOns.segmentCodes,
              })
              .from(planAddOns)
              .where(eq(planAddOns.planVersionId, planVersionId))
          : [];
      const allowedAddOns = addOns.filter(
        ({ segmentCodes }) => !segmentCodes.length || segmentCodes.includes(segmentCode),
      );
      const priced = priceQuote({ ...plan, addOns: allowedAddOns }, segmentCode, sites);
      const createdAt = new Date();
      const [quote] = await transaction
        .insert(quotes)
        .values({
          ...priced,
          planVersionId,
          buyerEmail,
          createdAt,
          expiresAt: new Date(createdAt.getTime() + quoteLifetimeMs),
        })
        .returning();
      return quote;
    });
  }
}
