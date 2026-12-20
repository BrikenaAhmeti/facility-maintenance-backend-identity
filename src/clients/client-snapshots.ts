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
  type User,
} from '../database/identity-schema';
import { cities } from '../database/plan-catalog-schema';
import { readPlan } from '../plans/plan-store';
import { readRegistrationQuote } from '../registration/registration-quote';
import { siteAddressKey } from '../site-address';
import { platformTeamMember, teamMember } from '../users/team-member';
import type {
  ClientAccessSnapshot,
  ClientPlanSnapshot,
  ClientTeamSnapshot,
} from './client-snapshot-types';

function cityKey(city: string) {
  return city
    .trim()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^-|-$/g, '');
}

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
      id: users.id,
      organizationId: users.organizationId,
      role: users.role,
      status: users.status,
      skills: users.skills,
      unitIds: users.unitIds,
      cityCodes: users.cityCodes,
      allSkills: users.allSkills,
      manageMaintenance: users.manageMaintenance,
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
    members: members.map(({ id, role, status, skills, unitIds }) => ({
      userId: id,
      role,
      status,
      skills,
      unitIds,
      active: active && status === 'active',
    })),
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
  const cityCatalog = sites.length ? await transaction.select().from(cities) : [];
  const team: ClientTeamSnapshot = {
    orgId: client.id,
    membershipRevision,
    mode: client.maintenanceMode,
    active,
    members: members.map((member) => teamMember(member, client.maintenanceMode, active)),
    siteCities: sites.map(({ ref, city }) => {
      const key = cityKey(city);
      const matches = cityCatalog.filter(
        ({ code, nameEn, nameSq }) =>
          code === key || cityKey(nameEn) === key || cityKey(nameSq) === key,
      );
      return { ref, cityCode: matches.length > 1 ? null : (matches[0]?.code ?? (key || null)) };
    }),
  };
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
  return { access, entitlement, team };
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
  const { access, entitlement, team } = await readClientSnapshots(
    transaction,
    client,
    version.revision,
  );
  await transaction.insert(identityEvents).values([
    { occurredAt: now, event: { type: 'ClientAccessSnapshot', data: access } },
    { occurredAt: now, event: { type: 'ClientPlanSnapshot', data: entitlement } },
    { occurredAt: now, event: { type: 'ClientTeamSnapshot', data: team } },
  ]);
  return access.active;
}

export async function queueUserMembership(
  transaction: AccountTransaction,
  user: User,
  now = new Date(),
) {
  if (user.organizationId) return queueClientSnapshots(transaction, user.organizationId, now);

  const [updated] = await transaction
    .update(users)
    .set({ teamRevision: sql`${users.teamRevision} + 1` })
    .where(eq(users.id, user.id))
    .returning({ revision: users.teamRevision });
  await transaction.insert(identityEvents).values({
    occurredAt: now,
    event: { type: 'PlatformTeamMemberSnapshot', data: platformTeamMember(user, updated.revision) },
  });
  return true;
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
