import {
  Catch,
  HttpException,
  Injectable,
  Logger,
  SetMetadata,
  type ArgumentsHost,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { mergeMap } from 'rxjs';
import { Database } from '../database/database';
import { isRecord } from '../shared/event';
import { getStatusCode, HttpExceptionFilter } from '../shared/http-exception-filter';
import { queueAudit } from './audit-record';

const auditRouteKey = Symbol('audit-route');
const auditAttemptKey = Symbol('audit-attempt');

type AuditRoute = {
  action: string;
  target: string;
  read?: 'list' | 'record' | 'organization';
};

type AuditAttempt = AuditRoute & { actor?: string; clientId?: string | null };
type AuditRequest = Request & { [auditAttemptKey]?: AuditAttempt };

export const Audited = (action: string, target: string, read?: AuditRoute['read']) =>
  SetMetadata(auditRouteKey, { action, target, read } satisfies AuditRoute);

export function identifyAuditActor(request: AuditRequest, actor: string, clientId: string | null) {
  const attempt = request[auditAttemptKey];
  if (attempt) Object.assign(attempt, { actor, clientId });
}

@Injectable()
export class AuditAttemptGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const route = this.reflector.get<AuditRoute>(auditRouteKey, context.getHandler());
    if (route) context.switchToHttp().getRequest<AuditRequest>()[auditAttemptKey] = { ...route };
    return true;
  }
}

@Injectable()
export class AuditReads implements NestInterceptor {
  constructor(private readonly database: Database) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    const route = request[auditAttemptKey];
    if (!route?.read) return next.handle();

    return next.handle().pipe(
      mergeMap(async (body) => {
        const data = route.read !== 'list' && isRecord(body) ? body : {};
        const id =
          data.id ??
          data.userId ??
          data.subscriptionId ??
          request.params.id ??
          request.params.registrationRequestId;
        const clientId = route.read === 'organization' ? id : (data.organizationId ?? data.orgId);
        await queueAudit(this.database.client, {
          actor: route.actor,
          clientId: typeof clientId === 'string' ? clientId : route.clientId,
          action: route.action,
          target: { type: route.target, id: typeof id === 'string' ? id : undefined },
        });
        return body;
      }),
    );
  }
}

@Catch()
export class AuditExceptionFilter extends HttpExceptionFilter {
  private readonly auditLogger = new Logger(AuditExceptionFilter.name);

  constructor(private readonly database: Database) {
    super();
  }

  async catch(exception: unknown, host: ArgumentsHost) {
    const request = host.switchToHttp().getRequest<AuditRequest>();
    const route = request[auditAttemptKey];
    const body = exception instanceof HttpException ? exception.getResponse() : undefined;
    if (
      route &&
      !(
        isRecord(body) &&
        (body.code === 'HTTP_RATE_LIMITED' || body.code === 'HTTP_RATE_LIMIT_UNAVAILABLE')
      )
    ) {
      const status = getStatusCode(exception);
      try {
        await queueAudit(this.database.client, {
          actor: route.actor,
          clientId: route.clientId,
          action: route.action,
          target: { type: route.target },
          outcome: [403, 404, 429].includes(status) ? 'denied' : 'failed',
        });
      } catch {
        this.auditLogger.error('Could not record the audit outcome');
      }
    }
    super.catch(exception, host);
  }
}
