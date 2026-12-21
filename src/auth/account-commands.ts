import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import { Database } from '../database/database';
import { queueUserMembership } from '../clients/client-snapshots';
import {
  identityEvents,
  invitations,
  passwordResets,
  users,
  type User,
} from '../database/identity-schema';
import {
  hashToken,
  invalidatePasswordResets,
  lockUser,
  replacePassword,
  requireActiveOrganization,
  requireActiveUser,
  userState,
  type AccountTransaction,
} from './account-store';
import { AuthKeys } from './auth-keys';
import { AuthRateLimit } from './auth-rate-limit';
import { hashPassword } from './password-hash';

const resetLifetimeMs = 10 * 60_000;
const resetAttemptLimit = 5;

async function canResetPassword(transaction: AccountTransaction, user: User) {
  try {
    await requireActiveUser(transaction, user);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenException) return false;
    throw error;
  }
}

function invalidInvitation() {
  return new BadRequestException({
    code: 'AUTH_INVALID_INVITATION',
    message: 'Invalid or expired invitation',
  });
}

export class ActivateCommand extends Command<void> {
  constructor(
    readonly token: string,
    readonly password: string,
  ) {
    super();
  }
}

@CommandHandler(ActivateCommand)
export class ActivateHandler implements ICommandHandler<ActivateCommand> {
  constructor(private readonly database: Database) {}

  async execute({ token, password }: ActivateCommand) {
    const invitation = await this.database.client.query.invitations.findFirst({
      columns: { id: true, userId: true },
      where: eq(invitations.tokenHash, hashToken(token)),
    });
    if (!invitation) throw invalidInvitation();

    await this.database.client.transaction(async (transaction) => {
      const user = await lockUser(transaction, eq(users.id, invitation.userId));
      if (user?.status !== 'invited') throw invalidInvitation();
      const { mode } = await requireActiveOrganization(transaction, user.organizationId);
      if (user.role === 'client_technician' && mode !== 'self') throw invalidInvitation();

      const now = new Date();
      const [used] = await transaction
        .update(invitations)
        .set({ usedAt: now })
        .where(
          and(
            eq(invitations.id, invitation.id),
            isNull(invitations.usedAt),
            gt(invitations.expiresAt, now),
          ),
        )
        .returning({ id: invitations.id });
      if (!used) throw invalidInvitation();

      const passwordHash = await hashPassword(password);
      const [activated] = await transaction
        .update(users)
        .set({ passwordHash, status: 'active' })
        .where(eq(users.id, user.id))
        .returning();
      await transaction.insert(identityEvents).values({
        occurredAt: new Date(),
        event: { type: 'UserActivated', data: userState(activated) },
      });
      await queueUserMembership(transaction, activated, now);
      await queueAudit(
        transaction,
        {
          actor: user.id,
          clientId: user.organizationId,
          action: 'auth.activate',
          target: { type: 'user', id: user.id },
          changedFields: ['status', 'password'],
        },
        now,
      );
    });
  }
}

export class ForgotPasswordCommand extends Command<void> {
  constructor(
    readonly email: string,
    readonly ip: string,
  ) {
    super();
  }
}

@CommandHandler(ForgotPasswordCommand)
export class ForgotPasswordHandler implements ICommandHandler<ForgotPasswordCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
    private readonly rateLimit: AuthRateLimit,
  ) {}

  async execute({ email, ip }: ForgotPasswordCommand) {
    if (!(await this.rateLimit.allowPasswordResetRequest(email, ip))) return;

    await this.database.client.transaction(async (transaction) => {
      const user = await lockUser(transaction, sql`lower(${users.email}) = ${email}`);
      const now = new Date();
      await queueAudit(
        transaction,
        {
          action: 'auth.forgot_password',
          target: { type: 'user', id: user?.id },
          clientId: user?.organizationId,
          outcome: 'requested',
        },
        now,
      );
      if (!user || !(await canResetPassword(transaction, user))) return;

      const id = randomUUID();
      const expiresAt = new Date(now.getTime() + resetLifetimeMs);
      const tokenHash = this.keys.hashResetCode(id, this.keys.resetCode(id));
      await invalidatePasswordResets(transaction, user.id, now);
      await transaction
        .insert(passwordResets)
        .values({ id, userId: user.id, tokenHash, expiresAt });
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: 'PasswordResetRequested',
          data: {
            resetId: id,
            userId: user.id,
            email: user.email,
            language: user.language,
            expiresAt: expiresAt.toISOString(),
          },
        },
      });
    });
  }
}

export class ResetPasswordCommand extends Command<void> {
  constructor(
    readonly email: string,
    readonly code: string,
    readonly password: string,
    readonly ip: string,
  ) {
    super();
  }
}

@CommandHandler(ResetPasswordCommand)
export class ResetPasswordHandler implements ICommandHandler<ResetPasswordCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
    private readonly rateLimit: AuthRateLimit,
  ) {}

  async execute({ email, code, password, ip }: ResetPasswordCommand) {
    await this.rateLimit.enforcePasswordResetIp(ip);

    const reset = await this.database.client.transaction(async (transaction) => {
      const user = await lockUser(transaction, sql`lower(${users.email}) = ${email}`);
      if (!user || !(await canResetPassword(transaction, user))) return false;

      const now = new Date();
      const [pending] = await transaction
        .select()
        .from(passwordResets)
        .where(
          and(
            eq(passwordResets.userId, user.id),
            isNull(passwordResets.usedAt),
            gt(passwordResets.expiresAt, now),
          ),
        )
        .orderBy(desc(passwordResets.createdAt))
        .limit(1);
      if (!pending || pending.attempts >= resetAttemptLimit) return false;

      const received = Buffer.from(this.keys.hashResetCode(pending.id, code));
      const expected = Buffer.from(pending.tokenHash);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        await transaction
          .update(passwordResets)
          .set({ attempts: pending.attempts + 1 })
          .where(eq(passwordResets.id, pending.id));
        return false;
      }

      await replacePassword(transaction, user.id, await hashPassword(password), now);
      await queueAudit(
        transaction,
        {
          actor: user.id,
          clientId: user.organizationId,
          action: 'auth.reset_password',
          target: { type: 'user', id: user.id },
          changedFields: ['password'],
        },
        now,
      );
      return true;
    });

    if (!reset) {
      throw new BadRequestException({
        code: 'AUTH_INVALID_RESET_CODE',
        message: 'Invalid or expired password reset code',
      });
    }
  }
}
