import { ConflictException, ForbiddenException } from '@nestjs/common';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { clientAccessGrants } from '../database/checkout-schema';
import type { Database } from '../database/database';
import {
  organizations,
  passwordResets,
  refreshTokens,
  users,
  type Organization,
  type User,
  type UserState,
} from '../database/identity-schema';

export type AccountTransaction = Pick<
  Database['client'],
  'select' | 'insert' | 'update' | 'execute'
>;

export function emailInUse() {
  return new ConflictException({ code: 'EMAIL_IN_USE', message: 'Email is already in use' });
}

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export async function lockUser(
  transaction: AccountTransaction,
  where: SQL,
): Promise<User | undefined> {
  const [user] = await transaction.select().from(users).where(where).for('update');
  return user;
}

export function isOrganizationActive(
  organization: Pick<Organization, 'status' | 'billingSuspendedAt'>,
) {
  return organization.status === 'active' && !organization.billingSuspendedAt;
}

export function userState(user: Omit<User, 'passwordHash'>, organizationActive = true): UserState {
  return {
    userId: user.id,
    orgId: user.organizationId,
    email: user.email,
    fullName: user.fullName,
    phone: user.phone,
    role: user.role,
    skills: user.skills,
    unitIds: user.unitIds,
    language: user.language,
    active: user.status === 'active' && organizationActive,
  };
}

export function userRecord(user: User) {
  return {
    ...userState(user),
    status: user.status,
    cityCodes: user.cityCodes,
    allSkills: user.allSkills,
    manageMaintenance: user.manageMaintenance,
    createdAt: user.createdAt,
  };
}

export type UserRecord = ReturnType<typeof userRecord>;

export function revokeRefreshTokens(transaction: AccountTransaction, userId: string, now: Date) {
  return transaction
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

export function invalidatePasswordResets(
  transaction: AccountTransaction,
  userId: string,
  now: Date,
) {
  return transaction
    .update(passwordResets)
    .set({ usedAt: now })
    .where(and(eq(passwordResets.userId, userId), isNull(passwordResets.usedAt)));
}

export async function replacePassword(
  transaction: AccountTransaction,
  userId: string,
  passwordHash: string,
  now: Date,
) {
  await transaction.update(users).set({ passwordHash }).where(eq(users.id, userId));
  await revokeRefreshTokens(transaction, userId, now);
  await invalidatePasswordResets(transaction, userId, now);
}

export async function requireActiveOrganization(
  transaction: AccountTransaction,
  organizationId: string | null,
  lock = true,
) {
  if (!organizationId) return { mode: null, grantExpiresAt: null };

  const lookup = transaction
    .select({
      status: organizations.status,
      billingSuspendedAt: organizations.billingSuspendedAt,
      mode: organizations.maintenanceMode,
      grantExpiresAt: clientAccessGrants.expiresAt,
    })
    .from(organizations)
    .leftJoin(clientAccessGrants, eq(clientAccessGrants.organizationId, organizations.id))
    .where(eq(organizations.id, organizationId));
  const [organization] = await (lock ? lookup.for('share', { of: organizations }) : lookup);
  if (!organization || !isOrganizationActive(organization)) {
    throw new ForbiddenException({
      code: 'AUTH_ORGANIZATION_SUSPENDED',
      message: 'Organization is suspended',
    });
  }
  const { mode, grantExpiresAt } = organization;
  if (grantExpiresAt && grantExpiresAt <= new Date()) {
    throw new ForbiddenException({
      code: 'CLIENT_GRANT_EXPIRED',
      message: 'The dated client access grant has expired',
    });
  }
  return { mode, grantExpiresAt };
}

export function requireActiveUser(
  transaction: AccountTransaction,
  user: Pick<User, 'status' | 'organizationId'>,
  lock = true,
) {
  if (user.status !== 'active') {
    throw new ForbiddenException({
      code: 'AUTH_USER_INACTIVE',
      message: 'User account is inactive',
    });
  }
  return requireActiveOrganization(transaction, user.organizationId, lock);
}
