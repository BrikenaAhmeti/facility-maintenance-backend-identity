import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { isUUID } from 'class-validator';
import { eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import {
  lockUser,
  replacePassword,
  requireActiveUser,
  userState,
  type AccountTransaction,
} from '../auth/account-store';
import { AuthRateLimit } from '../auth/auth-rate-limit';
import { hashPassword, verifyPassword } from '../auth/password-hash';
import { Database } from '../database/database';
import { identityEvents, users, type Organization, type User } from '../database/identity-schema';
import type { UpdateProfileDto } from './profile-dto';
import { teamPermissions } from './team-member';

async function activeProfile(transaction: AccountTransaction, userId: string, lock: boolean) {
  if (!isUUID(userId)) throw new UnauthorizedException('Invalid account');

  const where = eq(users.id, userId);
  const user = lock
    ? await lockUser(transaction, where)
    : (await transaction.select().from(users).where(where))[0];
  if (!user) throw new UnauthorizedException('Invalid account');

  const { mode } = await requireActiveUser(transaction, user);
  return { user, mode };
}

function profileRecord(user: User, mode: Organization['maintenanceMode'] | null) {
  return { ...userState(user), mode, permissions: teamPermissions(user, mode) };
}

type Profile = ReturnType<typeof profileRecord>;

export class GetProfileQuery extends Query<Profile> {
  constructor(readonly userId: string) {
    super();
  }
}

@QueryHandler(GetProfileQuery)
export class GetProfileHandler implements IQueryHandler<GetProfileQuery> {
  constructor(private readonly database: Database) {}

  execute({ userId }: GetProfileQuery) {
    return this.database.client.transaction(async (transaction) => {
      const { user, mode } = await activeProfile(transaction, userId, false);
      return profileRecord(user, mode);
    });
  }
}

export class UpdateProfileCommand extends Command<Profile> {
  constructor(
    readonly userId: string,
    readonly changes: UpdateProfileDto,
  ) {
    super();
  }
}

@CommandHandler(UpdateProfileCommand)
export class UpdateProfileHandler implements ICommandHandler<UpdateProfileCommand> {
  constructor(private readonly database: Database) {}

  execute({ userId, changes: { fullName, phone, language } }: UpdateProfileCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { user, mode } = await activeProfile(transaction, userId, true);
      const changes = { fullName, phone, language };
      const changedFields = (Object.keys(changes) as (keyof typeof changes)[]).filter(
        (field) => changes[field] !== undefined && changes[field] !== user[field],
      );
      if (!changedFields.length) return profileRecord(user, mode);

      const [updated] = await transaction
        .update(users)
        .set({ fullName, phone, language })
        .where(eq(users.id, userId))
        .returning();
      const state = userState(updated);
      await transaction.insert(identityEvents).values({
        occurredAt: new Date(),
        event: { type: 'UserUpdated', data: state },
      });
      await queueAudit(transaction, {
        actor: userId,
        clientId: user.organizationId,
        action: 'user.update_profile',
        target: { type: 'user', id: userId },
        changedFields,
      });
      return profileRecord(updated, mode);
    });
  }
}

export class ChangePasswordCommand extends Command<void> {
  constructor(
    readonly userId: string,
    readonly currentPassword: string,
    readonly newPassword: string,
  ) {
    super();
  }
}

@CommandHandler(ChangePasswordCommand)
export class ChangePasswordHandler implements ICommandHandler<ChangePasswordCommand> {
  constructor(
    private readonly database: Database,
    private readonly rateLimit: AuthRateLimit,
  ) {}

  async execute({ userId, currentPassword, newPassword }: ChangePasswordCommand) {
    await this.rateLimit.enforcePasswordChange(userId);
    await this.database.client.transaction(async (transaction) => {
      const { user } = await activeProfile(transaction, userId, true);
      if (!(await verifyPassword(currentPassword, user.passwordHash))) {
        throw new BadRequestException({
          code: 'AUTH_INVALID_PASSWORD',
          message: 'Current password is incorrect',
        });
      }
      await replacePassword(transaction, userId, await hashPassword(newPassword), new Date());
      await queueAudit(transaction, {
        actor: userId,
        clientId: user.organizationId,
        action: 'user.change_password',
        target: { type: 'user', id: userId },
        changedFields: ['password'],
      });
    });
  }
}
