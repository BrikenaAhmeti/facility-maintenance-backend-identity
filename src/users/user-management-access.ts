import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { eq } from 'drizzle-orm';
import { requireActiveUser, type AccountTransaction } from '../auth/account-store';
import { users, type User } from '../database/identity-schema';

export const userManagers = ['platform_admin', 'client_admin'] as const;
export const userReaders = [...userManagers, 'dispatcher', 'our_technician'] as const;

export async function requireUserAccess(
  transaction: AccountTransaction,
  actorId: string,
  roles: readonly User['role'][],
  lock = true,
) {
  if (!isUUID(actorId)) throw new UnauthorizedException('Invalid account');

  const lookup = transaction.select().from(users).where(eq(users.id, actorId));
  const [actor] = await (lock ? lookup.for('share') : lookup);
  if (!actor) throw new UnauthorizedException('Invalid account');
  if (!roles.includes(actor.role)) throw new ForbiddenException('User management access required');

  const { mode } = await requireActiveUser(transaction, actor, lock);
  return { actor, mode };
}
