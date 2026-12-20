import type { QuoteExtra, QuoteSite } from '../database/quote-schema';
import type {
  planCategoryCoverage,
  planItemCoverage,
  planLimits,
  planServiceHours,
} from '../database/plan-catalog-schema';
import type { Organization, RegistrationSite, User } from '../database/identity-schema';
import type { Subscription } from '../database/checkout-schema';
import type { TeamMember } from '../users/team-member';

type WithoutVersion<T> = Omit<T, 'planVersionId'>;
type SiteExtra = Pick<QuoteExtra, 'code' | 'quantity'>;

type SnapshotDates = {
  startsAt: string | null;
  endsAt: string | null;
  paidThrough: string | null;
  graceEndsAt: string | null;
  cancelAt: string | null;
  grantExpiresAt: string | null;
};

type ClientSnapshot = SnapshotDates & {
  orgId: string;
  membershipRevision: number;
  mode: Organization['maintenanceMode'];
};

export type ClientAccessSnapshot = ClientSnapshot & {
  active: boolean;
  manualHold: boolean;
  billingSuspendedAt: string | null;
  members: (Pick<User, 'role' | 'unitIds' | 'skills' | 'status'> & {
    userId: string;
    active: boolean;
  })[];
};

export type ClientTeamSnapshot = Pick<ClientSnapshot, 'orgId' | 'membershipRevision' | 'mode'> & {
  active: boolean;
  members: TeamMember[];
  siteCities: { ref: string; cityCode: string | null }[];
};

export type ClientPlanSnapshot = ClientSnapshot & {
  subscriptionId: string | null;
  demo: boolean;
  planVersionId: string | null;
  planCode: string | null;
  planVersion: number | null;
  segmentCode: string | null;
  billingPeriod: Subscription['billingPeriod'] | null;
  sites: (RegistrationSite &
    Pick<QuoteSite, 'coveredUnitCount' | 'staffCount'> & { addOns: SiteExtra[] })[];
  categories: WithoutVersion<typeof planCategoryCoverage.$inferSelect>[];
  items: WithoutVersion<typeof planItemCoverage.$inferSelect>[];
  addOns: (SiteExtra & { siteRef: string })[];
  limits: WithoutVersion<typeof planLimits.$inferSelect> | null;
  hours: WithoutVersion<typeof planServiceHours.$inferSelect>[];
};
