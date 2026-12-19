import { desc, eq, sql } from 'drizzle-orm';
import { userState, isOrganizationActive, type AccountTransaction } from '../auth/account-store';
import { paidThrough, renewalDeadlines } from '../billing/billing-calendar';
import { readTerm } from '../billing/billing-store';
import { clientAccessGrants, subscriptions } from '../database/checkout-schema';
import {
  clientAccessRevisions,
  identityEvents,
  organizations,
  registrationRequests,
  users,
  type Organization,
} from '../database/identity-schema';
import { readPlan } from '../plans/plan-store';
import { readRegistrationQuote } from '../registration/registration-quote';
import { siteAddressKey } from '../site-address';
import type { ClientAccessSnapshot, ClientPlanSnapshot } from './client-snapshot-types';

export async function readClientSnapshots(
  transaction: AccountTransaction,
  client: Organization,
  membershipRevision: number,
) {
  const [subscription] = await transaction
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, client.id))
    .orderBy(desc(subscriptions.createdAt), desc(subscriptions.id))
    .limit(1);
  const term = subscription ? await readTerm(transaction, subscription.id) : undefined;
  const [grant] = await transaction
    .select({ expiresAt: clientAccessGrants.expiresAt })
    .from(clientAccessGrants)
    .where(eq(clientAccessGrants.organizationId, client.id));
  const shared = {
    orgId: client.id,
    membershipRevision,
    mode: client.maintenanceMode,
    startsAt: term?.startsAt.toISOString() ?? null,
    endsAt: term?.endsAt.toISOString() ?? null,
    paidThrough: term ? paidThrough(term.endsAt) : null,
    graceEndsAt:
      term && !subscription?.cancelAt
        ? renewalDeadlines(term.endsAt).graceEndsAt.toISOString()
        : null,
    cancelAt: subscription?.cancelAt?.toISOString() ?? null,
    grantExpiresAt: grant?.expiresAt.toISOString() ?? null,
  };

  const members = await transaction
    .select({
      userId: users.id,
      role: users.role,
      status: users.status,
      skills: users.skills,
      unitIds: users.unitIds,
    })
    .from(users)
    .where(eq(users.organizationId, client.id))
    .orderBy(users.id);
  const active = isOrganizationActive(client);
  const access: ClientAccessSnapshot = {
    ...shared,
    active,
    manualHold: client.status === 'suspended',
    billingSuspendedAt: client.billingSuspendedAt?.toISOString() ?? null,
    members: members.map((member) => ({ ...member, active: active && member.status === 'active' })),
  };
  const plan = subscription ? await readPlan(transaction, subscription.planVersionId) : null;
  const accepted = subscription
    ? await readRegistrationQuote(transaction, subscription.registrationRequestId)
    : null;
  const [registration] = subscription
    ? await transaction
        .select({ sites: registrationRequests.sites })
        .from(registrationRequests)
        .where(eq(registrationRequests.id, subscription.registrationRequestId))
    : [];
  const quoteSites = new Map(
    accepted?.quote.snapshot.sites.map((site) => [siteAddressKey(site), site]),
  );
  const sites = (registration?.sites ?? []).map((site) => {
    const quoteSite = quoteSites.get(siteAddressKey(site));
    return {
      ...site,
      ...(quoteSite?.coveredUnitCount !== undefined && {
        coveredUnitCount: quoteSite.coveredUnitCount,
      }),
      ...(quoteSite?.staffCount !== undefined && { staffCount: quoteSite.staffCount }),
      addOns: quoteSite?.extras.map(({ code, quantity }) => ({ code, quantity })) ?? [],
    };
  });
  const entitlement: ClientPlanSnapshot = {
    ...shared,
    subscriptionId: subscription?.id ?? null,
    demo: subscription?.demo ?? false,
    planVersionId: plan?.id ?? null,
    planCode: plan?.code ?? null,
    planVersion: plan?.version ?? null,
    segmentCode: accepted?.quote.snapshot.segmentCode ?? null,
    billingPeriod: subscription?.billingPeriod ?? null,
    sites,
    categories: plan?.categoryCoverage ?? [],
    items: plan?.itemCoverage ?? [],
    addOns: sites.flatMap(({ ref, addOns }) => addOns.map((addOn) => ({ ...addOn, siteRef: ref }))),
    limits: plan?.limits ?? null,
    hours: plan?.serviceHours ?? [],
  };
  return { access, entitlement };
}

export async function queueClientSnapshots(
  transaction: AccountTransaction,
  orgId: string | null,
  now = new Date(),
) {
  if (!orgId) return true;
  const [version] = await transaction
    .insert(clientAccessRevisions)
    .values({ organizationId: orgId })
    .onConflictDoUpdate({
      target: clientAccessRevisions.organizationId,
      set: { revision: sql`${clientAccessRevisions.revision} + 1` },
    })
    .returning({ revision: clientAccessRevisions.revision });
  const [client] = await transaction
    .select()
    .from(organizations)
    .where(eq(organizations.id, orgId));
  const { access, entitlement } = await readClientSnapshots(transaction, client, version.revision);
  await transaction.insert(identityEvents).values([
    { occurredAt: now, event: { type: 'ClientAccessSnapshot', data: access } },
    { occurredAt: now, event: { type: 'ClientPlanSnapshot', data: entitlement } },
  ]);
  return access.active;
}

export async function queueMemberAccess(
  transaction: AccountTransaction,
  client: Organization,
  now: Date,
) {
  const records = await transaction.select().from(users).where(eq(users.organizationId, client.id));
  if (records.length) {
    await transaction.insert(identityEvents).values(
      records.map<typeof identityEvents.$inferInsert>((record) => ({
        occurredAt: now,
        event: { type: 'UserUpdated', data: userState(record, isOrganizationActive(client)) },
      })),
    );
  }
}
