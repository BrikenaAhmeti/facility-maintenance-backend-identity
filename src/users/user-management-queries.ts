import { ForbiddenException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import { userRecord, type UserRecord } from '../auth/account-store';
import { Database } from '../database/database';
import { users } from '../database/identity-schema';
import { requireUserAccess, userReaders } from './user-management-access';
import type { ListUsersDto } from './user-management-dto';

type UserPage = {
  data: UserRecord[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

export class ListUsersQuery extends Query<UserPage> {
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
        const pattern = search && '%' + search.replace(/[\\%_]/g, '\\$&') + '%';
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
        return {
          data: data.map(userRecord),
          meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
