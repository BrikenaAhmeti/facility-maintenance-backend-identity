import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, inArray, ne } from 'drizzle-orm';
import {
  emailInUse,
  invalidatePasswordResets,
  requireActiveOrganization,
  revokeRefreshTokens,
  userRecord,
  userState,
  type AccountTransaction,
  type UserRecord,
} from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import {
  createInvitation,
  invalidateInvitations,
  queueUserInvitation,
} from '../auth/invitation-store';
import { Database } from '../database/database';
import { queueClientSnapshots } from '../clients/client-snapshots';
import { identityEvents, users, type User } from '../database/identity-schema';
import { requireUserAccess, userManagers } from './user-management-access';
import type { InviteUserDto, UpdateUserDto } from './user-management-dto';

async function lockManagedUser(transaction: AccountTransaction, actorId: string, userId: string) {
  const { actor } = await requireUserAccess(transaction, actorId, userManagers);
  const scope = actor.organizationId
    ? and(
        eq(users.organizationId, actor.organizationId),
        inArray(users.role, ['client_user', 'client_technician']),
      )
    : ne(users.role, 'platform_admin');
  const [user] = await transaction
    .select()
    .from(users)
    .where(and(eq(users.id, userId), scope))
    .for('update');
  if (!user) throw new NotFoundException('User not found');
  return user;
}

async function sendInvitation(
  transaction: AccountTransaction,
  keys: AuthKeys,
  user: User,
  now: Date,
) {
  const { invitationId } = await createInvitation(transaction, keys, user.id, now);
  await queueUserInvitation(transaction, user, invitationId, now);
}

export class InviteUserCommand extends Command<UserRecord> {
  constructor(
    readonly actorId: string,
    readonly invitation: InviteUserDto,
  ) {
    super();
  }
}

@CommandHandler(InviteUserCommand)
export class InviteUserHandler implements ICommandHandler<InviteUserCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ actorId, invitation: { email, fullName, phone, role, language } }: InviteUserCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { actor, mode } = await requireUserAccess(transaction, actorId, userManagers);
      const allowed = actor.organizationId
        ? role === 'client_user' || (role === 'client_technician' && mode === 'self')
        : role === 'dispatcher' || role === 'our_technician';
      if (!allowed) throw new ForbiddenException('Cannot invite a user with this role');

      const [user] = await transaction
        .insert(users)
        .values({ email, fullName, phone, role, language, organizationId: actor.organizationId })
        .onConflictDoNothing()
        .returning();
      if (!user) throw emailInUse();

      await sendInvitation(transaction, this.keys, user, new Date());
      await queueClientSnapshots(transaction, user.organizationId);
      return userRecord(user);
    });
  }
}

export class UpdateUserCommand extends Command<UserRecord> {
  constructor(
    readonly actorId: string,
    readonly userId: string,
    readonly changes: UpdateUserDto,
  ) {
    super();
  }
}

@CommandHandler(UpdateUserCommand)
export class UpdateUserHandler implements ICommandHandler<UpdateUserCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, userId, changes: { skills, unitIds } }: UpdateUserCommand) {
    return this.database.client.transaction(async (transaction) => {
      const user = await lockManagedUser(transaction, actorId, userId);
      if (skills === undefined && unitIds === undefined) return userRecord(user);

      const [updated] = await transaction
        .update(users)
        .set({ skills, unitIds })
        .where(eq(users.id, user.id))
        .returning();
      const active = await queueClientSnapshots(transaction, updated.organizationId);
      await transaction.insert(identityEvents).values({
        event: { type: 'UserUpdated', data: userState(updated, active) },
      });
      return userRecord(updated);
    });
  }
}

export class UpdateUserStatusCommand extends Command<UserRecord> {
  constructor(
    readonly actorId: string,
    readonly userId: string,
    readonly status: User['status'],
  ) {
    super();
  }
}

@CommandHandler(UpdateUserStatusCommand)
export class UpdateUserStatusHandler implements ICommandHandler<UpdateUserStatusCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, userId, status }: UpdateUserStatusCommand) {
    return this.database.client.transaction(async (transaction) => {
      const user = await lockManagedUser(transaction, actorId, userId);
      if (user.status === status) return userRecord(user);
      if (
        (status === 'active' && (user.status === 'invited' || !user.passwordHash)) ||
        (status === 'invited' && user.passwordHash)
      ) {
        throw new ConflictException({
          code: 'USER_STATUS_CONFLICT',
          message: 'Status does not match the account activation state',
        });
      }

      const now = new Date();
      const [updated] = await transaction
        .update(users)
        .set({ status })
        .where(eq(users.id, user.id))
        .returning();
      if (status === 'deactivated') {
        await revokeRefreshTokens(transaction, user.id, now);
        await invalidatePasswordResets(transaction, user.id, now);
        await invalidateInvitations(transaction, user.id, now);
      }
      const active = await queueClientSnapshots(transaction, updated.organizationId, now);
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: status === 'deactivated' ? 'UserDeactivated' : 'UserUpdated',
          data: userState(updated, active),
        },
      });
      return userRecord(updated);
    });
  }
}

export class ResendInvitationCommand extends Command<void> {
  constructor(
    readonly actorId: string,
    readonly userId: string,
  ) {
    super();
  }
}

@CommandHandler(ResendInvitationCommand)
export class ResendInvitationHandler implements ICommandHandler<ResendInvitationCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ actorId, userId }: ResendInvitationCommand) {
    return this.database.client.transaction(async (transaction) => {
      const user = await lockManagedUser(transaction, actorId, userId);
      if (user.status !== 'invited') {
        throw new ConflictException({
          code: 'USER_NOT_INVITED',
          message: 'Account is not awaiting activation',
        });
      }
      const { mode } = await requireActiveOrganization(transaction, user.organizationId);
      if (user.role === 'client_technician' && mode !== 'self') {
        throw new ForbiddenException('Cannot invite a technician to a managed organization');
      }

      const now = new Date();
      await invalidateInvitations(transaction, user.id, now);
      await sendInvitation(transaction, this.keys, user, now);
    });
  }
}
