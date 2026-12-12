import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Database } from '../database/database';
import { organizations, refreshTokens, users, type AuthClient } from '../database/identity-schema';
import { AccessTokenSigner } from './access-token';

export type SessionCredentials = { client: AuthClient; refreshToken?: string };
export type SessionTokens = { accessToken: string; refreshToken: string; refreshExpiresAt: Date };

type SessionTransaction = Pick<Database['client'], 'select' | 'insert' | 'update'>;
type User = typeof users.$inferSelect;

const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1_000;

export function invalidCredentials() {
  return new UnauthorizedException({
    code: 'AUTH_INVALID_CREDENTIALS',
    message: 'Invalid email or password',
  });
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthSessions {
  constructor(
    private readonly database: Database,
    private readonly signer: AccessTokenSigner,
  ) {}

  issue(userId: string, passwordHash: string, client: AuthClient) {
    return this.database.client.transaction(async (transaction) => {
      const user = await this.lockUser(transaction, userId);
      if (!user || user.passwordHash !== passwordHash) throw invalidCredentials();

      return this.createTokens(
        transaction,
        user,
        client,
        randomUUID(),
        new Date(Date.now() + refreshLifetimeMs),
      );
    });
  }

  async rotate(credentials: SessionCredentials) {
    const presented = await this.findToken(credentials);
    if (!presented) return;

    return this.database.client.transaction(async (transaction) => {
      const user = await this.lockUser(transaction, presented.userId);
      if (!user) return;

      const [token] = await transaction
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, presented.id))
        .for('update');
      if (!token) return;

      const now = new Date();
      if (token.revokedAt) {
        await transaction
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)));
        return;
      }
      if (token.expiresAt <= now) return;

      await transaction
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(eq(refreshTokens.id, token.id));
      return this.createTokens(transaction, user, token.client, token.sessionId, token.expiresAt);
    });
  }

  async revoke(credentials: SessionCredentials) {
    const presented = await this.findToken(credentials);
    if (!presented) return;

    await this.database.client.transaction(async (transaction) => {
      if (!(await this.lockUser(transaction, presented.userId))) return;

      await transaction
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(refreshTokens.userId, presented.userId),
            eq(refreshTokens.sessionId, presented.sessionId),
            isNull(refreshTokens.revokedAt),
          ),
        );
    });
  }

  private async findToken({ refreshToken, client }: SessionCredentials) {
    if (!refreshToken || !/^[a-zA-Z0-9_-]{43}$/.test(refreshToken)) return;

    return this.database.client.query.refreshTokens.findFirst({
      columns: { id: true, userId: true, sessionId: true },
      where: and(
        eq(refreshTokens.tokenHash, tokenHash(refreshToken)),
        eq(refreshTokens.client, client),
      ),
    });
  }

  private async lockUser(transaction: SessionTransaction, userId: string) {
    const [user] = await transaction.select().from(users).where(eq(users.id, userId)).for('update');
    return user;
  }

  private async createTokens(
    transaction: SessionTransaction,
    user: User,
    client: AuthClient,
    sessionId: string,
    refreshExpiresAt: Date,
  ): Promise<SessionTokens> {
    const mode = await this.activeMaintenanceMode(transaction, user);
    const accessToken = await this.signer.sign(user, mode);
    const refreshToken = randomBytes(32).toString('base64url');
    await transaction.insert(refreshTokens).values({
      userId: user.id,
      client,
      sessionId,
      tokenHash: tokenHash(refreshToken),
      expiresAt: refreshExpiresAt,
    });

    return { accessToken, refreshToken, refreshExpiresAt };
  }

  private async activeMaintenanceMode(transaction: SessionTransaction, user: User) {
    if (user.status !== 'active') {
      throw new ForbiddenException({
        code: 'AUTH_USER_INACTIVE',
        message: 'User account is inactive',
      });
    }
    if (!user.organizationId) return null;

    const [organization] = await transaction
      .select({
        status: organizations.status,
        maintenanceMode: organizations.maintenanceMode,
      })
      .from(organizations)
      .where(eq(organizations.id, user.organizationId))
      .for('share');
    if (organization?.status !== 'active') {
      throw new ForbiddenException({
        code: 'AUTH_ORGANIZATION_SUSPENDED',
        message: 'Organization is suspended',
      });
    }
    return organization.maintenanceMode;
  }
}
