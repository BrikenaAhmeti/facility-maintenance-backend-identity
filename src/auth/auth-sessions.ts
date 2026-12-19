import { Injectable, UnauthorizedException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { Database } from '../database/database';
import {
  organizations,
  refreshTokens,
  users,
  type AuthClient,
  type User,
} from '../database/identity-schema';
import { AccessTokenSigner } from './access-token';
import {
  hashToken,
  lockUser,
  requireActiveUser,
  revokeRefreshTokens,
  type AccountTransaction,
} from './account-store';

export type SessionCredentials = { client: AuthClient; refreshToken?: string };
export type SessionTokens = { accessToken: string; refreshToken: string; refreshExpiresAt: Date };

const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1_000;

export function invalidCredentials() {
  return new UnauthorizedException({
    code: 'AUTH_INVALID_CREDENTIALS',
    message: 'Invalid email or password',
  });
}

@Injectable()
export class AuthSessions {
  constructor(
    private readonly database: Database,
    private readonly signer: AccessTokenSigner,
  ) {}

  issue(userId: string, passwordHash: string, client: AuthClient) {
    return this.database.client.transaction(async (transaction) => {
      const user = await lockUser(transaction, eq(users.id, userId));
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
      const user = await lockUser(transaction, eq(users.id, presented.userId));
      if (!user) return;
      if (user.organizationId) {
        await transaction
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, user.organizationId))
          .for('share');
      }

      const [token] = await transaction
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.id, presented.id))
        .for('update');
      if (!token) return;

      const now = new Date();
      if (token.revokedAt) {
        await revokeRefreshTokens(transaction, user.id, now);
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
      if (!(await lockUser(transaction, eq(users.id, presented.userId)))) return;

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
        eq(refreshTokens.tokenHash, hashToken(refreshToken)),
        eq(refreshTokens.client, client),
      ),
    });
  }

  private async createTokens(
    transaction: AccountTransaction,
    user: User,
    client: AuthClient,
    sessionId: string,
    refreshExpiresAt: Date,
  ): Promise<SessionTokens> {
    const { mode, grantExpiresAt } = await requireActiveUser(transaction, user);
    const accessToken = await this.signer.sign(user, mode, grantExpiresAt);
    const refreshToken = randomBytes(32).toString('base64url');
    await transaction.insert(refreshTokens).values({
      userId: user.id,
      client,
      sessionId,
      tokenHash: hashToken(refreshToken),
      expiresAt: refreshExpiresAt,
    });

    return { accessToken, refreshToken, refreshExpiresAt };
  }
}
