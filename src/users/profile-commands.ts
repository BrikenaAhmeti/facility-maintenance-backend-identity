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
import { identityEvents, users, type UserState } from '../database/identity-schema';
import type { UpdateProfileDto } from './profile-dto';

async function activeProfile(transaction: AccountTransaction, userId: string, lock: boolean) {
  if (!isUUID(userId)) throw new UnauthorizedException('Invalid account');

  const where = eq(users.id, userId);
  const user = lock
    ? await lockUser(transaction, where)
    : (await transaction.select().from(users).where(where))[0];
  if (!user) throw new UnauthorizedException('Invalid account');

  await requireActiveUser(transaction, user);
  return user;
}

export class GetProfileQuery extends Query<UserState> {
  constructor(readonly userId: string) {
    super();
  }
}

@QueryHandler(GetProfileQuery)
export class GetProfileHandler implements IQueryHandler<GetProfileQuery> {
  constructor(private readonly database: Database) {}

  execute({ userId }: GetProfileQuery) {
    return this.database.client.transaction(async (transaction) =>
      userState(await activeProfile(transaction, userId, false)),
    );
  }
}

export class UpdateProfileCommand extends Command<UserState> {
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
      const user = await activeProfile(transaction, userId, true);
      if (
        (fullName === undefined || fullName === user.fullName) &&
        (phone === undefined || phone === user.phone) &&
        (language === undefined || language === user.language)
      ) {
        return userState(user);
      }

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
      return state;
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
      const user = await activeProfile(transaction, userId, true);
      if (!(await verifyPassword(currentPassword, user.passwordHash))) {
        throw new BadRequestException({
          code: 'AUTH_INVALID_PASSWORD',
          message: 'Current password is incorrect',
        });
      }
      await replacePassword(transaction, userId, await hashPassword(newPassword), new Date());
    });
  }
}
