import { UnauthorizedException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { sql } from 'drizzle-orm';
import { Database } from '../database/database';
import { users, type AuthClient } from '../database/identity-schema';
import {
  AuthSessions,
  invalidCredentials,
  type SessionCredentials,
  type SessionTokens,
} from './auth-sessions';
import { LoginRateLimit } from './login-rate-limit';
import { verifyPassword } from './password-hash';

export class LoginCommand extends Command<SessionTokens> {
  constructor(
    readonly email: string,
    readonly password: string,
    readonly client: AuthClient,
  ) {
    super();
  }
}

@CommandHandler(LoginCommand)
export class LoginHandler implements ICommandHandler<LoginCommand> {
  constructor(
    private readonly database: Database,
    private readonly rateLimit: LoginRateLimit,
    private readonly sessions: AuthSessions,
  ) {}

  async execute(command: LoginCommand) {
    const email = command.email.trim().toLowerCase();
    await this.rateLimit.enforceEmail(email);

    const user = await this.database.client.query.users.findFirst({
      columns: { id: true, passwordHash: true },
      where: sql`lower(${users.email}) = ${email}`,
    });
    const verified = await verifyPassword(command.password, user?.passwordHash);
    if (!verified || !user?.passwordHash) {
      await this.rateLimit.enforceEmail(email, 'add');
      throw invalidCredentials();
    }

    await this.rateLimit.enforceEmail(email, 'clear');
    return this.sessions.issue(user.id, user.passwordHash, command.client);
  }
}

export class RefreshCommand extends Command<SessionTokens> {
  constructor(readonly credentials: SessionCredentials) {
    super();
  }
}

@CommandHandler(RefreshCommand)
export class RefreshHandler implements ICommandHandler<RefreshCommand> {
  constructor(private readonly sessions: AuthSessions) {}

  async execute(command: RefreshCommand) {
    const tokens = await this.sessions.rotate(command.credentials);
    if (!tokens) {
      throw new UnauthorizedException({
        code: 'AUTH_INVALID_REFRESH_TOKEN',
        message: 'Invalid or expired refresh token',
      });
    }
    return tokens;
  }
}

export class LogoutCommand extends Command<void> {
  constructor(readonly credentials: SessionCredentials) {
    super();
  }
}

@CommandHandler(LogoutCommand)
export class LogoutHandler implements ICommandHandler<LogoutCommand> {
  constructor(private readonly sessions: AuthSessions) {}

  execute(command: LogoutCommand) {
    return this.sessions.revoke(command.credentials);
  }
}
