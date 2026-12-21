import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { queueAudit } from '../audit/audit-record';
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
import { queueUserMembership } from '../clients/client-snapshots';
import { identityEvents, users, type User } from '../database/identity-schema';
import { requireTechnicianSeat } from './technician-seats';
import { requireTeamAccess, userInviters, userManagers } from './user-management-access';
import type { InviteUserDto, UpdateUserDto } from './user-management-dto';

async function lockManagedUser(
  transaction: AccountTransaction,
  actorId: string,
  userId: string,
  roles: readonly User['role'][] = userManagers,
) {
  const { actor, mode } = await requireTeamAccess(transaction, actorId, roles);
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
  return { user, mode };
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

  execute({ actorId, invitation }: InviteUserCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { actor, mode } = await requireTeamAccess(transaction, actorId, userInviters);
      const { role } = invitation;
      const allowed = actor.organizationId
        ? role === 'client_user' || (role === 'client_technician' && mode === 'self')
        : role === 'dispatcher' || role === 'our_technician';
      if (!allowed) throw new ForbiddenException('Cannot invite a user with this role');
      if (actor.organizationId && role === 'client_technician') {
        await requireTechnicianSeat(transaction, actor.organizationId);
      }

      const [user] = await transaction
        .insert(users)
        .values({ ...invitation, organizationId: actor.organizationId })
        .onConflictDoNothing()
        .returning();
      if (!user) throw emailInUse();

      await sendInvitation(transaction, this.keys, user, new Date());
      await queueUserMembership(transaction, user);
      await queueAudit(transaction, {
        actor: actorId,
        clientId: user.organizationId,
        action: 'user.invite',
        target: { type: 'user', id: user.id },
        changedFields: ['role', 'status'],
      });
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

  execute({
    actorId,
    userId,
    changes: { skills, unitIds, cityCodes, allSkills },
  }: UpdateUserCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { user } = await lockManagedUser(transaction, actorId, userId);
      const changes = { skills, unitIds, cityCodes, allSkills };
      if (Object.values(changes).every((value) => value === undefined)) return userRecord(user);
      const changedFields = (Object.keys(changes) as (keyof typeof changes)[]).filter(
        (field) => changes[field] !== undefined && !isDeepStrictEqual(changes[field], user[field]),
      );

      const [updated] = await transaction
        .update(users)
        .set(changes)
        .where(eq(users.id, user.id))
        .returning();
      const active = await queueUserMembership(transaction, updated);
      await transaction.insert(identityEvents).values({
        event: { type: 'UserUpdated', data: userState(updated, active) },
      });
      if (changedFields.length) {
        await queueAudit(transaction, {
          actor: actorId,
          clientId: user.organizationId,
          action: 'user.update',
          target: { type: 'user', id: user.id },
          changedFields,
        });
      }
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
      const { user } = await lockManagedUser(transaction, actorId, userId);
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
      if (user.organizationId && user.role === 'client_technician' && status !== 'deactivated') {
        await requireTechnicianSeat(transaction, user.organizationId);
      }

      const now = new Date();
      const [updated] = await transaction
        .update(users)
        .set({ status, manageMaintenance: status === 'deactivated' ? false : undefined })
        .where(eq(users.id, user.id))
        .returning();
      if (status === 'deactivated') {
        await revokeRefreshTokens(transaction, user.id, now);
        await invalidatePasswordResets(transaction, user.id, now);
        await invalidateInvitations(transaction, user.id, now);
      }
      const active = await queueUserMembership(transaction, updated, now);
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: status === 'deactivated' ? 'UserDeactivated' : 'UserUpdated',
          data: userState(updated, active),
        },
      });
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: user.organizationId,
          action: 'user.change_status',
          target: { type: 'user', id: user.id },
          changedFields:
            user.manageMaintenance !== updated.manageMaintenance
              ? ['status', 'manageMaintenance']
              : ['status'],
        },
        now,
      );
      return userRecord(updated);
    });
  }
}

export class SetManageMaintenanceCommand extends Command<UserRecord> {
  constructor(
    readonly actorId: string,
    readonly userId: string,
    readonly granted: boolean,
  ) {
    super();
  }
}

@CommandHandler(SetManageMaintenanceCommand)
export class SetManageMaintenanceHandler implements ICommandHandler<SetManageMaintenanceCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, userId, granted }: SetManageMaintenanceCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { user, mode } = await lockManagedUser(transaction, actorId, userId, ['client_admin']);
      if (
        user.role !== 'client_technician' ||
        (granted && (mode !== 'self' || user.status !== 'active'))
      ) {
        throw new ForbiddenException({
          code: 'MANAGE_MAINTENANCE_NOT_ALLOWED',
          message:
            'Only active technicians in self-managed organizations may supervise maintenance',
        });
      }
      if (user.manageMaintenance === granted) return userRecord(user);

      const [updated] = await transaction
        .update(users)
        .set({ manageMaintenance: granted })
        .where(eq(users.id, userId))
        .returning();
      await queueUserMembership(transaction, updated);
      await queueAudit(transaction, {
        actor: actorId,
        clientId: user.organizationId,
        action: 'user.manage_maintenance_permission',
        target: { type: 'user', id: user.id },
        changedFields: ['manageMaintenance'],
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
      const { user } = await lockManagedUser(transaction, actorId, userId, userInviters);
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
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: user.organizationId,
          action: 'user.resend_invitation',
          target: { type: 'user', id: user.id },
        },
        now,
      );
    });
  }
}
