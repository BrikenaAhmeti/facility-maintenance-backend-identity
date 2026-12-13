import { ForbiddenException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import { userRecord, type UserRecord } from '../auth/account-store';
import { Database } from '../database/database';
import { users } from '../database/identity-schema';
import { pageResult, searchPattern, type Page } from '../pagination';
import { requireUserAccess, userReaders } from './user-management-access';
import type { ListUsersDto } from './user-management-dto';

export class ListUsersQuery extends Query<Page<UserRecord>> {
  constructor(
    readonly actorId: string,
    readonly filters: ListUsersDto,
  ) {
    super();
  }
}

@QueryHandler(ListUsersQuery)
export class ListUsersHandler implements IQueryHandler<ListUsersQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, filters: { role, status, search, orgId, page, pageSize } }: ListUsersQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        const { actor } = await requireUserAccess(transaction, actorId, userReaders, false);
        if (actor.organizationId && orgId) {
          throw new ForbiddenException('Organization filters require a platform account');
        }

        const organizationId = actor.organizationId ?? orgId;
        const pattern = searchPattern(search);
        const filter = and(
          role && eq(users.role, role),
          status && eq(users.status, status),
          organizationId ? eq(users.organizationId, organizationId) : undefined,
          pattern ? or(ilike(users.fullName, pattern), ilike(users.email, pattern)) : undefined,
        );
        const [{ total }] = await transaction.select({ total: count() }).from(users).where(filter);
        const data = await transaction
          .select()
          .from(users)
          .where(filter)
          .orderBy(desc(users.createdAt), desc(users.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        return pageResult(data.map(userRecord), total, { page, pageSize });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
