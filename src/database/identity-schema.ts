import { sql } from 'drizzle-orm';
import type { AuditRecorded } from '../audit/audit-record';
import type {
  ClientAccessSnapshot,
  ClientPlanSnapshot,
  ClientTeamSnapshot,
} from '../clients/client-snapshot-types';
import type { PlatformTeamMemberSnapshot } from '../users/team-member';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const organizationType = pgEnum('organization_type', ['private', 'building', 'business']);
export const maintenanceMode = pgEnum('maintenance_mode', ['self', 'managed']);
export const organizationStatus = pgEnum('organization_status', ['active', 'suspended']);
export const userRole = pgEnum('user_role', [
  'platform_admin',
  'dispatcher',
  'our_technician',
  'client_admin',
  'client_user',
  'client_technician',
]);
export const userStatus = pgEnum('user_status', ['invited', 'active', 'deactivated']);
export const userLanguage = pgEnum('user_language', ['en', 'sq']);
export const authClient = pgEnum('auth_client', ['web', 'mobile']);
export type AuthClient = (typeof authClient.enumValues)[number];
export const registrationRequestStatus = pgEnum('registration_request_status', [
  'pending_verification',
  'pending',
  'approved',
  'rejected',
  'awaiting_payment',
]);
export const registrationSiteScopes = [
  'home',
  'common_areas',
  'building_with_units',
  'business',
] as const;

export type RegistrationSite = {
  ref: string;
  name: string;
  city: string;
  address: string;
  scope: (typeof registrationSiteScopes)[number];
};

function dateTime(name: string) {
  return timestamp(name, { withTimezone: true });
}

function tokenColumns() {
  return {
    id: uuid('id').defaultRandom().primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: dateTime('expires_at').notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  };
}

export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    type: organizationType('type').notNull(),
    maintenanceMode: maintenanceMode('maintenance_mode').notNull(),
    status: organizationStatus('status').default('active').notNull(),
    billingSuspendedAt: dateTime('billing_suspended_at'),
    businessNumber: text('business_number'),
    buildingName: text('building_name'),
    unitCount: integer('unit_count'),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [check('organizations_unit_count_check', sql`${table.unitCount} >= 0`)],
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').references(() => organizations.id),
    email: text('email').notNull(),
    passwordHash: text('password_hash'),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    role: userRole('role').notNull(),
    status: userStatus('status').default('invited').notNull(),
    language: userLanguage('language').default('en').notNull(),
    skills: text('skills').array().default([]).notNull(),
    cityCodes: text('city_codes').array().default([]).notNull(),
    allSkills: boolean('all_skills').default(false).notNull(),
    manageMaintenance: boolean('manage_maintenance').default(false).notNull(),
    teamRevision: integer('team_revision').default(0).notNull(),
    unitIds: text('unit_ids').array().default([]).notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('users_email_unique').on(sql`lower(${table.email})`),
    index('users_organization_id_idx').on(table.organizationId),
    check(
      'users_role_organization_check',
      sql`(${table.organizationId} is null) = (${table.role} in ('platform_admin', 'dispatcher', 'our_technician'))`,
    ),
    check(
      'users_active_password_check',
      sql`${table.status} <> 'active' or ${table.passwordHash} is not null`,
    ),
    check(
      'users_manage_maintenance_check',
      sql`not ${table.manageMaintenance} or (${table.role} = 'client_technician' and ${table.status} = 'active')`,
    ),
  ],
);

export const clientAccessRevisions = pgTable('client_access_revisions', {
  organizationId: uuid('organization_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  revision: integer('revision').default(1).notNull(),
});

export const registrationRequests = pgTable(
  'registration_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationName: text('organization_name').notNull(),
    organizationType: organizationType('organization_type').notNull(),
    maintenanceMode: maintenanceMode('maintenance_mode').notNull(),
    sites: jsonb('sites').$type<RegistrationSite[]>(),
    businessNumber: text('business_number'),
    buildingName: text('building_name'),
    unitCount: integer('unit_count'),
    email: text('email').notNull(),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    language: userLanguage('language').default('en').notNull(),
    status: registrationRequestStatus('status').default('pending_verification').notNull(),
    reason: text('reason'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: dateTime('reviewed_at'),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    check('registration_requests_unit_count_check', sql`${table.unitCount} >= 0`),
    index('registration_requests_email_idx').on(sql`lower(${table.email})`),
  ],
);

export const emailVerifications = pgTable(
  'email_verifications',
  {
    ...tokenColumns(),
    registrationRequestId: uuid('registration_request_id').notNull(),
    usedAt: dateTime('used_at'),
    attempts: integer('attempts').default(0).notNull(),
  },
  (table) => [
    index('email_verifications_registration_request_id_idx').on(table.registrationRequestId),
    foreignKey({
      name: 'email_verifications_registration_request_fk',
      columns: [table.registrationRequestId],
      foreignColumns: [registrationRequests.id],
    }).onDelete('cascade'),
  ],
);

export const invitations = pgTable(
  'invitations',
  {
    ...tokenColumns(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    usedAt: dateTime('used_at'),
  },
  (table) => [index('invitations_user_id_idx').on(table.userId)],
);

export const passwordResets = pgTable(
  'password_resets',
  {
    ...tokenColumns(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    usedAt: dateTime('used_at'),
    attempts: integer('attempts').default(0).notNull(),
  },
  (table) => [index('password_resets_user_id_idx').on(table.userId)],
);

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    ...tokenColumns(),
    sessionId: uuid('session_id').defaultRandom().notNull(),
    client: authClient('client').default('web').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    revokedAt: dateTime('revoked_at'),
  },
  (table) => [index('refresh_tokens_user_id_idx').on(table.userId)],
);

export type User = typeof users.$inferSelect;
export type Organization = typeof organizations.$inferSelect;
export type RegistrationRequest = typeof registrationRequests.$inferSelect;

export type UserState = Pick<
  User,
  'email' | 'fullName' | 'phone' | 'role' | 'skills' | 'unitIds' | 'language'
> & {
  userId: string;
  orgId: string | null;
  active: boolean;
};

type RegistrationRecipient = Pick<RegistrationRequest, 'email' | 'language'>;
type RegistrationReference = RegistrationRecipient & { registrationRequestId: string };

export type ClientState = Omit<Organization, 'id' | 'createdAt' | 'billingSuspendedAt'> & {
  orgId: string;
  createdAt: string;
};

type PaymentReference = {
  registrationRequestId: string;
  invoiceId: string;
  paymentAttemptId: string;
  amountCents: number;
  currency: 'EUR';
};

export type BillingNotice = {
  orgId: string;
  subscriptionId: string;
  registrationRequestId: string;
  invoiceId: string;
  dueAt: string;
  graceEndsAt: string;
  payer: Pick<User, 'email' | 'language'>;
  staff: Pick<User, 'email' | 'language'>[];
};

export type IdentityEvent =
  | { type: 'AuditRecorded'; data: AuditRecorded }
  | { type: 'UserActivated' | 'UserUpdated' | 'UserDeactivated'; data: UserState }
  | { type: 'ClientUpdated' | 'ClientModeChanged'; data: ClientState }
  | { type: 'ClientAccessSnapshot'; data: ClientAccessSnapshot }
  | { type: 'ClientPlanSnapshot'; data: ClientPlanSnapshot }
  | { type: 'ClientTeamSnapshot'; data: ClientTeamSnapshot }
  | { type: 'PlatformTeamMemberSnapshot'; data: PlatformTeamMemberSnapshot }
  | {
      type: 'UserInvited';
      data: Pick<User, 'email' | 'language'> & { invitationId: string };
    }
  | {
      type: 'PasswordResetRequested';
      data: Pick<UserState, 'userId' | 'email' | 'language'> & {
        resetId: string;
        expiresAt: string;
      };
    }
  | {
      type: 'EmailVerificationRequested';
      data: RegistrationReference & { verificationId: string; expiresAt: string };
    }
  | {
      type: 'RegistrationSubmitted';
      data: RegistrationReference & Pick<RegistrationRequest, 'organizationType'>;
    }
  | {
      type: 'RegistrationApproved';
      data: RegistrationReference & {
        invitationId: string;
        organizationId: string;
        userId: string;
        expiresAt: string;
      };
    }
  | {
      type: 'PaymentSucceeded';
      data: PaymentReference & { organizationId: string; receiptId: string };
    }
  | {
      type: 'PaymentFailed';
      data: PaymentReference & { reason: 'declined' | 'cancelled' };
    }
  | {
      type: 'SubscriptionRenewalPaid';
      data: PaymentReference & {
        organizationId: string;
        subscriptionId: string;
        receiptId: string;
        paidThrough: string;
        method: 'test' | 'cash';
      };
    }
  | {
      type: 'SubscriptionRenewalFailed';
      data: BillingNotice & {
        organizationId: string;
        paymentAttemptId: string | null;
        amountCents: number;
        currency: 'EUR';
        reason: 'declined' | 'cancelled' | 'missed';
      };
    }
  | {
      type: 'SubscriptionRenewalWarning' | 'SubscriptionAccessSuspended';
      data: BillingNotice;
    }
  | {
      type: 'SubscriptionAccessRestored';
      data: BillingNotice & { accessActive: boolean; manualHold: boolean; paidThrough: string };
    }
  | {
      type: 'SubscriptionRecoveryRequested';
      data: Pick<User, 'email' | 'language'> & {
        orgId: string;
        subscriptionId: string;
        registrationRequestId: string;
        linkId: string;
        expiresAt: string;
      };
    }
  | {
      type: 'RegistrationRejected';
      data: RegistrationRecipient & { reason: string };
    };

export const identityEvents = pgTable('identity_events', {
  sequence: integer('sequence').primaryKey().generatedAlwaysAsIdentity(),
  eventId: uuid('event_id').defaultRandom().notNull(),
  occurredAt: dateTime('occurred_at').defaultNow().notNull(),
  event: jsonb('event').$type<IdentityEvent>().notNull(),
});
