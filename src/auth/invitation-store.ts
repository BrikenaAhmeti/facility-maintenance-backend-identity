import { and, eq, isNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { identityEvents, invitations, type User } from '../database/identity-schema';
import { hashToken, type AccountTransaction } from './account-store';
import type { AuthKeys } from './auth-keys';

const invitationLifetimeMs = 7 * 24 * 60 * 60_000;

export async function createInvitation(
  transaction: AccountTransaction,
  keys: AuthKeys,
  userId: string,
  now: Date,
) {
  const invitationId = randomUUID();
  const expiresAt = new Date(now.getTime() + invitationLifetimeMs);
  await transaction.insert(invitations).values({
    id: invitationId,
    userId,
    tokenHash: hashToken(keys.invitationToken(invitationId)),
    expiresAt,
  });
  return { invitationId, expiresAt };
}

export function invalidateInvitations(transaction: AccountTransaction, userId: string, now: Date) {
  return transaction
    .update(invitations)
    .set({ usedAt: now })
    .where(and(eq(invitations.userId, userId), isNull(invitations.usedAt)));
}

export function queueUserInvitation(
  transaction: AccountTransaction,
  { email, language }: Pick<User, 'email' | 'language'>,
  invitationId: string,
  now: Date,
) {
  return transaction.insert(identityEvents).values({
    occurredAt: now,
    event: { type: 'UserInvited', data: { invitationId, email, language } },
  });
}
