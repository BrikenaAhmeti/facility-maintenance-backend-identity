import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, gt, inArray } from 'drizzle-orm';
import { providedFields, queueAudit } from '../audit/audit-record';
import { Database } from '../database/database';
import { customerSegments, planVersions } from '../database/plan-catalog-schema';
import { requireUserAccess } from '../users/user-management-access';
import type { CreatePlanDraftDto, EditPlanDraftDto } from './plan-dto';
import {
  latestPlanVersion,
  lockPlanCode,
  planAdmins,
  publishPlanVersion,
  readPlan,
  writePlanTerms,
  type CatalogTransaction,
  type PlanRecord,
  type PlanTerms,
  type PlanVersion,
} from './plan-store';

type PlanChange =
  | { type: 'create'; input: CreatePlanDraftDto }
  | { type: 'edit'; id: string; input: EditPlanDraftDto }
  | { type: 'publish' | 'archive' | 'delete'; id: string };

async function validateTerms(transaction: CatalogTransaction, terms: PlanTerms) {
  const codes = terms.segmentCodes;
  if (codes?.length) {
    const segments = await transaction
      .select({ code: customerSegments.code })
      .from(customerSegments)
      .where(inArray(customerSegments.code, codes));
    if (segments.length !== codes.length) throw new BadRequestException('Unknown plan segment');
  }
  if (terms.serviceHours?.some(({ opensAt, closesAt }) => opensAt >= closesAt)) {
    throw new BadRequestException('Service hours must close after they open');
  }
  const coverage = [...(terms.categoryCoverage ?? []), ...(terms.itemCoverage ?? [])];
  if (coverage.some(({ emergencyOnly, covered }) => emergencyOnly && !covered)) {
    throw new BadRequestException('Emergency-only coverage must cover the category or item');
  }
}

function validatePublication(plan: PlanRecord) {
  if (!plan.sitePricing || !plan.segmentCodes.length) {
    throw new UnprocessableEntityException({
      code: 'PLAN_DRAFT_INCOMPLETE',
      message: 'An offer needs site pricing and at least one customer segment',
    });
  }
  if (
    plan.addOns.some(({ segmentCodes }) =>
      segmentCodes.some((code) => !plan.segmentCodes.includes(code)),
    )
  ) {
    throw new BadRequestException('Add-on segments must belong to the offer');
  }
  const hasManagedTerms =
    plan.categoryCoverage.length ||
    plan.itemCoverage.length ||
    plan.serviceHours.length ||
    plan.limits?.visitsPerSitePerYear != null ||
    plan.limits?.registeredAcUnitsPerSite != null ||
    plan.limits?.acCleaningsPerSitePerYear != null ||
    plan.addOns.some(
      ({ requiredCategoryCode, extendsHours24x7 }) => requiredCategoryCode || extendsHours24x7,
    );
  if (plan.maintenanceMode === 'self' && hasManagedTerms) {
    throw new UnprocessableEntityException({
      code: 'SELF_PLAN_DISPATCH_NOT_ALLOWED',
      message: 'Self-managed plans cannot include DomusCare service terms',
    });
  }
}

function requireDraft(version: PlanVersion) {
  if (version.status !== 'draft') {
    throw new ConflictException({
      code: 'PLAN_VERSION_IMMUTABLE',
      message: 'Only drafts can be edited or deleted',
    });
  }
}

async function lockVersion(transaction: CatalogTransaction, id: string) {
  const filter = eq(planVersions.id, id);
  const [entry] = await transaction
    .select({ code: planVersions.code })
    .from(planVersions)
    .where(filter);
  if (!entry) throw new NotFoundException('Plan version not found');
  await lockPlanCode(transaction, entry.code);
  const [locked] = await transaction.select().from(planVersions).where(filter).for('update');
  if (!locked) throw new NotFoundException('Plan version not found');
  return locked;
}

export class ChangePlanCommand extends Command<PlanRecord | undefined> {
  constructor(
    readonly actorId: string,
    readonly change: PlanChange,
  ) {
    super();
  }
}

@CommandHandler(ChangePlanCommand)
export class ChangePlanHandler implements ICommandHandler<ChangePlanCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, change }: ChangePlanCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, planAdmins);
      if (change.type === 'create') {
        const draft = await this.create(transaction, change.input);
        await queueAudit(transaction, {
          actor: actorId,
          action: 'plan.create',
          target: { type: 'plan_version', id: draft.id },
          changedFields: [...providedFields(change.input), 'status'],
        });
        return draft;
      }

      const version = await lockVersion(transaction, change.id);
      let plan: PlanRecord | undefined;
      let changedFields = ['status'];
      switch (change.type) {
        case 'edit':
          requireDraft(version);
          plan = await this.edit(transaction, version.id, change.input);
          changedFields = providedFields(change.input);
          break;
        case 'publish':
          if (version.status === 'published') return readPlan(transaction, version.id);
          plan = await this.publish(transaction, version);
          break;
        case 'archive':
          if (version.status === 'draft')
            throw new ConflictException('Publish the draft before archiving it');
          if (version.status === 'archived') return readPlan(transaction, version.id);
          await transaction
            .update(planVersions)
            .set({ status: 'archived' })
            .where(eq(planVersions.id, version.id));
          plan = await readPlan(transaction, version.id);
          break;
        case 'delete':
          requireDraft(version);
          await transaction.delete(planVersions).where(eq(planVersions.id, version.id));
          changedFields = [];
      }
      await queueAudit(transaction, {
        actor: actorId,
        action: `plan.${change.type}`,
        target: { type: 'plan_version', id: version.id },
        changedFields,
      });
      return plan;
    });
  }

  private async create(
    transaction: CatalogTransaction,
    {
      code,
      name,
      maintenanceMode,
      billingIntervalMonths = 1,
      basePriceCents,
      ...terms
    }: CreatePlanDraftDto,
  ) {
    if (!name || !maintenanceMode || basePriceCents === undefined) {
      throw new BadRequestException('A draft requires a name, mode and base price');
    }
    await lockPlanCode(transaction, code);
    const previous = await latestPlanVersion(transaction, code);
    const [draft] = await transaction
      .insert(planVersions)
      .values({
        code,
        name,
        maintenanceMode,
        billingIntervalMonths,
        basePriceCents,
        version: (previous?.version ?? 0) + 1,
      })
      .returning();
    await validateTerms(transaction, terms);
    await writePlanTerms(transaction, draft.id, terms);
    return readPlan(transaction, draft.id);
  }

  private async edit(
    transaction: CatalogTransaction,
    id: string,
    { name, maintenanceMode, billingIntervalMonths, basePriceCents, ...terms }: EditPlanDraftDto,
  ) {
    await validateTerms(transaction, terms);
    if (
      [name, maintenanceMode, billingIntervalMonths, basePriceCents].some(
        (value) => value !== undefined,
      )
    ) {
      await transaction
        .update(planVersions)
        .set({ name, maintenanceMode, billingIntervalMonths, basePriceCents })
        .where(eq(planVersions.id, id));
    }
    await writePlanTerms(transaction, id, terms);
    return readPlan(transaction, id);
  }

  private async publish(transaction: CatalogTransaction, version: PlanVersion) {
    const plan = await readPlan(transaction, version.id);
    requireDraft(version);
    validatePublication(plan);
    const [newer] = await transaction
      .select({ id: planVersions.id })
      .from(planVersions)
      .where(
        and(
          eq(planVersions.code, version.code),
          gt(planVersions.version, version.version),
          inArray(planVersions.status, ['published', 'archived']),
        ),
      )
      .limit(1);
    if (newer) {
      throw new ConflictException({
        code: 'PLAN_VERSION_SUPERSEDED',
        message: 'A newer version of this offer has already been published',
      });
    }
    await publishPlanVersion(transaction, version);
    return readPlan(transaction, version.id);
  }
}
