import { ConflictException } from '@nestjs/common';
import { and, count, eq, ne } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import { queueClientState } from '../clients/client-store';
import { layoutUsage, workOrderUsage } from '../database/billing-usage-schema';
import {
  subscriptionChanges,
  subscriptions,
  type Subscription,
  type SubscriptionChange,
  type SubscriptionSelection,
} from '../database/checkout-schema';
import { clientAccessRevisions, organizations, users } from '../database/identity-schema';
import { readPlan, type PlanRecord } from '../plans/plan-store';
import { siteAddressKey } from '../site-address';
import { readSubscriptionSelection } from './subscription-selection';

const blockMessages = {
  PLAN_USAGE_UNKNOWN: 'Current usage is required before changing this plan',
  PLAN_LIMIT_EXCEEDED: 'Current usage exceeds the proposed plan limits',
  PLAN_OPEN_WORK_ORDERS: 'Resolve open work orders before reducing or changing this plan',
  PLAN_CHANGE_STALE: 'The active plan changed. Request a new quote',
  PLAN_CHANGE_UNAVAILABLE: 'The selected plan version is no longer available',
};

export type PlanChangeBlock = keyof typeof blockMessages;

export function planChangeBlocked(code: PlanChangeBlock) {
  return new ConflictException({ code, message: blockMessages[code] });
}

const usageYear = new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Europe/Tirane' });
const over = (limit: number | null | undefined, used: number) => limit != null && used > limit;

export async function downgradeBlock(
  transaction: AccountTransaction,
  subscription: Subscription,
  current: SubscriptionSelection,
  proposed: SubscriptionSelection,
  plan: PlanRecord,
  now: Date,
): Promise<PlanChangeBlock | undefined> {
  const clientId = subscription.organizationId;
  if (!clientId) return 'PLAN_USAGE_UNKNOWN';
  const [revision] = await transaction
    .select({ revision: clientAccessRevisions.revision })
    .from(clientAccessRevisions)
    .where(eq(clientAccessRevisions.organizationId, clientId));
  const [layout] = await transaction
    .select()
    .from(layoutUsage)
    .where(eq(layoutUsage.clientId, clientId));
  const rows = await transaction
    .select()
    .from(workOrderUsage)
    .where(eq(workOrderUsage.clientId, clientId));
  const jobs = new Map(rows.map(({ siteRef, snapshot }) => [siteRef, snapshot]));
  const counts = new Map(layout?.snapshot.sites.map((site) => [site.siteRef, site]));
  const pricedSites = new Map(
    proposed.pricing.snapshot.sites.map((site) => [siteAddressKey(site), site]),
  );
  const target = new Map(
    proposed.sites.map((site) => [site.ref, pricedSites.get(siteAddressKey(site))]),
  );
  const year = Number(usageYear.format(now));
  if (
    !revision ||
    !layout ||
    counts.size !== current.sites.length ||
    !current.sites.length ||
    layout.snapshot.activeNodes !==
      layout.snapshot.sites.reduce((sum, site) => sum + site.activeNodes, 0)
  )
    return 'PLAN_USAGE_UNKNOWN';

  for (const { ref } of current.sites) {
    const usage = jobs.get(ref);
    if (
      !counts.has(ref) ||
      !usage?.siteOnPlan ||
      usage.subscriptionId !== subscription.id ||
      usage.membershipRevision !== revision.revision ||
      usage.planVersionId !== subscription.planVersionId ||
      (plan.limits?.visitsPerSitePerYear != null && usage.year !== year)
    )
      return 'PLAN_USAGE_UNKNOWN';
  }
  if (current.sites.some(({ ref }) => (jobs.get(ref)?.unresolvedJobs ?? 0) > 0))
    return 'PLAN_OPEN_WORK_ORDERS';

  const [{ seats }] = await transaction
    .select({ seats: count() })
    .from(users)
    .where(
      and(
        eq(users.organizationId, clientId),
        eq(users.role, 'client_technician'),
        ne(users.status, 'deactivated'),
      ),
    );
  const { limits, maintenanceMode } = plan;
  if (
    over(limits?.maxNodes, layout.snapshot.activeNodes) ||
    over(maintenanceMode === 'managed' ? 0 : limits?.maxTechnicians, seats)
  )
    return 'PLAN_LIMIT_EXCEEDED';

  for (const [ref, used] of counts) {
    const site = target.get(ref);
    if (!site) {
      if (used.activeSites || used.activeNodes || used.coveredUnits || used.registeredAcUnits)
        return 'PLAN_LIMIT_EXCEEDED';
      continue;
    }
    const includedAc =
      limits?.registeredAcUnitsPerSite ?? (maintenanceMode === 'managed' ? 0 : null);
    const extraAc = site.extras.find(({ code }) => code === 'extra_ac')?.quantity ?? 0;
    const usage = jobs.get(ref);
    const includedVisits =
      (usage?.reservedIncludedVisits ?? 0) + (usage?.consumedIncludedVisits ?? 0);
    if (
      over(limits?.maxNodesPerSite, used.activeNodes) ||
      over(includedAc === null ? null : includedAc + extraAc, used.registeredAcUnits) ||
      over(site.scope === 'common_areas' ? 0 : site.coveredUnitCount, used.coveredUnits) ||
      over(limits?.visitsPerSitePerYear, includedVisits)
    )
      return 'PLAN_LIMIT_EXCEEDED';
  }
}

export async function subscriptionChangeBlock(
  transaction: AccountTransaction,
  subscription: Subscription,
  change: SubscriptionChange,
  now: Date,
) {
  const current = await readSubscriptionSelection(transaction, subscription);
  if (!current || current.changeId !== change.fromChangeId) return 'PLAN_CHANGE_STALE';
  const plan = await readPlan(transaction, change.planVersionId);
  if (plan.status !== 'published' && plan.id !== subscription.planVersionId)
    return 'PLAN_CHANGE_UNAVAILABLE';
  if (change.timing === 'renewal')
    return downgradeBlock(transaction, subscription, current, change.selection, plan, now);
}

export async function applySubscriptionChange(
  transaction: AccountTransaction,
  subscription: Subscription,
  change: SubscriptionChange,
  now: Date,
) {
  const orgId = subscription.organizationId;
  if (!orgId) throw planChangeBlocked('PLAN_CHANGE_STALE');
  const mode = change.selection.pricing.snapshot.maintenanceMode;
  const [client] = await transaction
    .select()
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .for('no key update');
  if (!client) throw planChangeBlocked('PLAN_CHANGE_STALE');
  if (client.maintenanceMode !== mode) {
    if (change.timing !== 'renewal') throw planChangeBlocked('PLAN_CHANGE_STALE');
    const [updated] = await transaction
      .update(organizations)
      .set({ maintenanceMode: mode })
      .where(eq(organizations.id, orgId))
      .returning();
    await queueClientState(transaction, updated, 'ClientModeChanged');
  }
  await transaction
    .update(subscriptions)
    .set({ planVersionId: change.planVersionId })
    .where(eq(subscriptions.id, subscription.id));
  await transaction
    .update(subscriptionChanges)
    .set({ state: 'applied', appliedAt: now })
    .where(eq(subscriptionChanges.id, change.id));
  await queueAudit(
    transaction,
    {
      clientId: orgId,
      action: 'billing.apply_plan_change',
      target: { type: 'plan_change', id: change.id },
      changedFields: [
        'planVersionId',
        'sites',
        ...(client.maintenanceMode !== mode ? ['maintenanceMode'] : []),
      ],
    },
    now,
  );
}
