import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { identifyAuditActor } from '../audit/audit-http';
import { Database } from '../database/database';
import { users } from '../database/identity-schema';
import { apiPrefix } from '../environment';
import type { AuthenticatedRequest } from '../shared/auth-decorators';
import { SharedConfig } from '../shared/shared-config';
import { requireActiveUser } from './account-store';
import { AuthRateLimit, requestIp } from './auth-rate-limit';

export function invalidOrigin() {
  return new ForbiddenException({ code: 'AUTH_INVALID_ORIGIN', message: 'Origin is not allowed' });
}

@Injectable()
export class IdentityRequestGuard implements CanActivate {
  constructor(
    private readonly config: SharedConfig,
    private readonly rateLimit: AuthRateLimit,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    if (!request.route.path.startsWith(`/${apiPrefix}/`)) return true;
    await this.rateLimit.enforceApiIp(requestIp(request));
    const origin = request.get('origin');
    if (origin !== undefined && !this.config.allowsOrigin(origin)) throw invalidOrigin();
    return true;
  }
}

@Injectable()
export class CurrentMembershipGuard implements CanActivate {
  constructor(private readonly database: Database) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.user;
    if (!token) return true;
    if (!isUUID(token.sub)) throw new UnauthorizedException('Invalid account');

    await this.database.client.transaction(
      async (transaction) => {
        const account = await transaction.query.users.findFirst({
          where: eq(users.id, token.sub),
          columns: {
            id: true,
            organizationId: true,
            role: true,
            status: true,
            unitIds: true,
            language: true,
          },
        });
        if (!account) throw new UnauthorizedException('Invalid account');
        identifyAuditActor(request, account.id, account.organizationId);
        const { mode } = await requireActiveUser(transaction, account, false);
        if (
          token.roles.length !== 1 ||
          token.roles[0] !== account.role ||
          (token.orgId ?? null) !== account.organizationId
        ) {
          throw new UnauthorizedException({
            code: 'AUTH_MEMBERSHIP_CHANGED',
            message: 'Request a new access token',
          });
        }
        request.user = {
          ...token,
          orgId: account.organizationId,
          role: account.role,
          mode,
          unitIds: account.unitIds,
          language: account.language,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    return true;
  }
}
