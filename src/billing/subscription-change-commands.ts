import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { and, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import { queueClientSnapshots } from '../clients/client-snapshots';
import {
  invoices,
  subscriptionChanges,
  type SubscriptionChange,
  type SubscriptionSelection,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { organizations } from '../database/identity-schema';
import { customerSegments } from '../database/plan-catalog-schema';
import { readPlan } from '../plans/plan-store';
import { priceQuote } from '../quotes/quote-pricing';
import { supportsSiteScopes } from '../registration/registration-quote';
import { siteAddressKey } from '../site-address';
import { requireUserAccess } from '../users/user-management-access';
import { billingRoles, requireBillingScope } from './billing-access';
import { calendarDate } from './billing-calendar';
import {
  cancelInvoiceAttempt,
  findInvoice,
  lockBillingAccount,
  paidTermsAfter,
  readTerm,
  saveInvoice,
  subscriptionNotPayable,
  type BillingAccount,
} from './billing-store';
import type { QuoteSubscriptionChangeDto } from './subscription-change-dto';
import {
  applySubscriptionChange,
  downgradeBlock,
  planChangeBlocked,
  subscriptionChangeBlock,
} from './subscription-change-policy';
import { prorateSubscriptionIncrease } from './subscription-proration';
import { readSubscriptionSelection } from './subscription-selection';

const quoteLifetimeMs = 30 * 60_000;

async function changeAccount(
  transaction: AccountTransaction,
  actorId: string,
  subscriptionId: string,
) {
  const { actor } = await requireUserAccess(transaction, actorId, billingRoles, false);
  const account = await lockBillingAccount(
    transaction,
    subscriptionId,
    actor.organizationId ?? undefined,
  );
  requireBillingScope(actor, account.subscription.organizationId);
  return account;
}

function requireActivePlan(account: BillingAccount): asserts account is BillingAccount & {
  subscription: BillingAccount['subscription'] & { organizationId: string };
} {
  const { subscription, request } = account;
  if (
    !subscription.organizationId ||
    subscription.status !== 'active' ||
    subscription.cancelAt ||
    request.status !== 'approved'
  )
    throw subscriptionNotPayable();
}

function keepsExistingCoverage(current: SubscriptionSelection, next: SubscriptionSelection) {
  const byAddress = new Map(
    next.pricing.snapshot.sites.map((site) => [siteAddressKey(site), site]),
  );
  return current.pricing.snapshot.sites.every((site) => {
    const updated = byAddress.get(siteAddressKey(site));
    return (
      updated &&
      site.scope === updated.scope &&
      (updated.coveredUnitCount === undefined ||
        (site.coveredUnitCount !== undefined &&
          updated.coveredUnitCount >= site.coveredUnitCount)) &&
      (updated.staffCount ?? 0) >= (site.staffCount ?? 0) &&
      site.extras.every(({ code, quantity }) =>
        updated.extras.some((extra) => extra.code === code && extra.quantity >= quantity),
      )
    );
  });
}

type ChangeResult = SubscriptionChange & { invoiceId: string | null };

async function changeResult(
  transaction: AccountTransaction,
  change: SubscriptionChange,
): Promise<ChangeResult> {
  const [invoice] = await transaction
    .select({ id: invoices.id })
    .from(invoices)
    .where(eq(invoices.planChangeId, change.id))
    .limit(1);
  return { ...change, invoiceId: invoice?.id ?? null };
}

async function findChange(
  transaction: AccountTransaction,
  subscriptionId: string,
  changeId: string,
) {
  const [change] = await transaction
    .select()
    .from(subscriptionChanges)
    .where(
      and(
        eq(subscriptionChanges.subscriptionId, subscriptionId),
        eq(subscriptionChanges.id, changeId),
      ),
    );
  if (!change) throw new NotFoundException('Subscription change not found');
  return change;
}

export class QuoteSubscriptionChangeCommand extends Command<ChangeResult> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
    readonly input: QuoteSubscriptionChangeDto,
  ) {
    super();
  }
}

@CommandHandler(QuoteSubscriptionChangeCommand)
export class QuoteSubscriptionChangeHandler implements ICommandHandler<QuoteSubscriptionChangeCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId, input }: QuoteSubscriptionChangeCommand) {
    return this.database.client.transaction(async (transaction) => {
      const account = await changeAccount(transaction, actorId, subscriptionId);
      requireActivePlan(account);
      const { subscription } = account;
      const now = new Date();
      const term = await readTerm(transaction, subscriptionId);
      const current = await readSubscriptionSelection(transaction, subscription);
      const [client] = await transaction
        .select()
        .from(organizations)
        .where(eq(organizations.id, subscription.organizationId));
      if (!term || !current || !client) throw subscriptionNotPayable();
      const planVersionId = input.planVersionId ?? subscription.planVersionId;
      const segmentCode = input.segmentCode ?? current.pricing.snapshot.segmentCode;
      const plan = await readPlan(transaction, planVersionId);
      const [segment] = await transaction
        .select()
        .from(customerSegments)
        .where(eq(customerSegments.code, segmentCode));
      if (
        !plan.sitePricing ||
        plan.billingIntervalMonths !== 1 ||
        (plan.status !== 'published' && plan.id !== subscription.planVersionId) ||
        !plan.segmentCodes.includes(segmentCode) ||
        segment?.organizationType !== client.type ||
        !supportsSiteScopes(client.type, segmentCode, input.sites)
      )
        throw new UnprocessableEntityException({
          code: 'PLAN_CHANGE_NOT_ELIGIBLE',
          message: 'The selected plan does not cover these sites and customer segment',
        });
      const addOns = plan.addOns.filter(
        ({ segmentCodes }) => !segmentCodes.length || segmentCodes.includes(segmentCode),
      );
      const pricing = priceQuote(
        { ...plan, ...plan.sitePricing, addOns },
        segmentCode,
        input.sites,
      );
      if (!pricing.monthlyTotalCents) throw subscriptionNotPayable();
      const existing = new Map(current.sites.map((site) => [siteAddressKey(site), site]));
      const sites = input.sites.map(({ name, scope, city, address }) => {
        const previous = existing.get(siteAddressKey({ city, address }));
        return {
          ref: previous?.ref ?? randomUUID(),
          name: name ?? previous?.name ?? Array.from(address).slice(0, 120).join(''),
          scope,
          city,
          address,
        };
      });
      const selection = { pricing, sites };
      const increase =
        plan.id === subscription.planVersionId &&
        plan.maintenanceMode === client.maintenanceMode &&
        segmentCode === current.pricing.snapshot.segmentCode &&
        pricing.monthlyTotalCents >= current.pricing.monthlyTotalCents &&
        keepsExistingCoverage(current, selection);
      const timing = increase ? 'payment' : 'renewal';
      let proration: SubscriptionChange['proration'] = null;
      if (increase) {
        const [active, ...prepaid] = await paidTermsAfter(transaction, subscriptionId, now);
        if (!active || active.startsAt > now) throw subscriptionNotPayable();
        const difference =
          subscription.billingPeriod === 'annual'
            ? pricing.annualTotalCents - current.pricing.annualTotalCents
            : pricing.monthlyTotalCents - current.pricing.monthlyTotalCents;
        proration = prorateSubscriptionIncrease(
          active.startsAt,
          active.endsAt,
          now,
          difference * active.periods,
          prepaid.reduce((total, item) => total + difference * item.periods, 0),
        );
      } else {
        const block = await downgradeBlock(
          transaction,
          subscription,
          current,
          selection,
          plan,
          now,
        );
        if (block) throw planChangeBlocked(block);
      }
      const [change] = await transaction
        .insert(subscriptionChanges)
        .values({
          subscriptionId,
          planVersionId,
          fromChangeId: current.changeId,
          selection,
          timing,
          termEndsAt: term.endsAt,
          proration,
          createdBy: actorId,
          createdAt: now,
          expiresAt: new Date(now.getTime() + quoteLifetimeMs),
        })
        .returning();
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: subscription.organizationId,
          action: 'billing.quote_plan_change',
          target: { type: 'plan_change', id: change.id },
          outcome: 'requested',
        },
        now,
      );
      return { ...change, invoiceId: null };
    });
  }
}

export class AcceptSubscriptionChangeCommand extends Command<ChangeResult> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
    readonly changeId: string,
  ) {
    super();
  }
}

@CommandHandler(AcceptSubscriptionChangeCommand)
export class AcceptSubscriptionChangeHandler implements ICommandHandler<AcceptSubscriptionChangeCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId, changeId }: AcceptSubscriptionChangeCommand) {
    return this.database.client.transaction(async (transaction) => {
      const account = await changeAccount(transaction, actorId, subscriptionId);
      requireActivePlan(account);
      const { subscription } = account;
      const change = await findChange(transaction, subscriptionId, changeId);
      if (change.state !== 'quoted') return changeResult(transaction, change);
      const now = new Date();
      const term = await readTerm(transaction, subscriptionId);
      if (change.expiresAt <= now || term?.endsAt.getTime() !== change.termEndsAt.getTime())
        throw new ConflictException({
          code: 'PLAN_CHANGE_QUOTE_EXPIRED',
          message: 'Request a current plan change quote',
        });
      if (change.timing === 'payment' && change.termEndsAt <= now) throw subscriptionNotPayable();
      const blocked = await subscriptionChangeBlock(transaction, subscription, change, now);
      if (blocked) throw planChangeBlocked(blocked);
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: subscription.organizationId,
          action: 'billing.accept_plan_change',
          target: { type: 'plan_change', id: change.id },
          changedFields: ['state'],
        },
        now,
      );

      const [previous] = await transaction
        .select()
        .from(subscriptionChanges)
        .where(
          and(
            eq(subscriptionChanges.subscriptionId, subscriptionId),
            inArray(subscriptionChanges.state, ['awaiting_payment', 'scheduled']),
          ),
        );
      if (previous?.state === 'awaiting_payment' && previous.expiresAt > now) {
        throw new ConflictException({
          code: 'PLAN_CHANGE_PENDING',
          message: 'A plan change is already awaiting payment',
        });
      }
      if (previous) {
        await transaction
          .update(subscriptionChanges)
          .set({ state: 'superseded' })
          .where(eq(subscriptionChanges.id, previous.id));
        const [voided] = await transaction
          .update(invoices)
          .set({ status: 'void' })
          .where(
            and(
              eq(invoices.planChangeId, previous.id),
              eq(invoices.kind, 'plan_change'),
              eq(invoices.status, 'pending'),
            ),
          )
          .returning({ id: invoices.id });
        if (voided) await cancelInvoiceAttempt(transaction, voided.id);
      }
      if (change.timing === 'renewal') {
        const renewal = await findInvoice(
          transaction,
          subscriptionId,
          calendarDate(change.termEndsAt),
        );
        if (renewal?.status === 'pending') await cancelInvoiceAttempt(transaction, renewal.id);
        const [scheduled] = await transaction
          .update(subscriptionChanges)
          .set({ state: 'scheduled' })
          .where(eq(subscriptionChanges.id, change.id))
          .returning();
        return changeResult(transaction, scheduled);
      }
      const amount = change.proration?.amountCents;
      if (amount === undefined) throw planChangeBlocked('PLAN_CHANGE_STALE');
      if (!amount) {
        await applySubscriptionChange(transaction, subscription, change, now);
        await queueClientSnapshots(transaction, subscription.organizationId, now);
        return { ...change, state: 'applied' as const, appliedAt: now, invoiceId: null };
      }
      const invoice = await saveInvoice(
        transaction,
        subscriptionId,
        null,
        1,
        {
          currency: 'EUR',
          totalCents: amount,
          lines: [{ position: 1, code: 'plan_proration', quantity: 1, unitPriceCents: amount }],
        },
        undefined,
        { kind: 'plan_change', planChangeId: change.id },
      );
      const [pending] = await transaction
        .update(subscriptionChanges)
        .set({ state: 'awaiting_payment' })
        .where(eq(subscriptionChanges.id, change.id))
        .returning();
      return { ...pending, invoiceId: invoice.id };
    });
  }
}

export class ReadSubscriptionChangeQuery extends Query<ChangeResult> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
    readonly changeId: string,
  ) {
    super();
  }
}

@QueryHandler(ReadSubscriptionChangeQuery)
export class ReadSubscriptionChangeHandler implements IQueryHandler<ReadSubscriptionChangeQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId, changeId }: ReadSubscriptionChangeQuery) {
    return this.database.client.transaction(async (transaction) => {
      const account = await changeAccount(transaction, actorId, subscriptionId);
      const change = await findChange(transaction, account.subscription.id, changeId);
      await queueAudit(transaction, {
        actor: actorId,
        clientId: account.subscription.organizationId,
        action: 'billing.read_plan_change',
        target: { type: 'plan_change', id: change.id },
      });
      return changeResult(transaction, change);
    });
  }
}
