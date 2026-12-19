import { NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { count, desc, eq, ilike, or } from 'drizzle-orm';
import { Database } from '../database/database';
import { organizations, type Organization } from '../database/identity-schema';
import { pageResult, searchPattern, type Page, type SearchPaginationDto } from '../pagination';
import { requireUserAccess } from '../users/user-management-access';
import { clientManagers, clientRecord } from './client-store';

export class ListClientsQuery extends Query<Page<Organization>> {
  constructor(
    readonly actorId: string,
    readonly filters: SearchPaginationDto,
  ) {
    super();
  }
}

@QueryHandler(ListClientsQuery)
export class ListClientsHandler implements IQueryHandler<ListClientsQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, filters }: ListClientsQuery) {
    const pattern = searchPattern(filters.search);
    const filter = pattern
      ? or(
          ilike(organizations.name, pattern),
          ilike(organizations.buildingName, pattern),
          ilike(organizations.businessNumber, pattern),
        )
      : undefined;
    return this.database.client.transaction(
      async (transaction) => {
        await requireUserAccess(transaction, actorId, clientManagers, false);
        const [{ total }] = await transaction
          .select({ total: count() })
          .from(organizations)
          .where(filter);
        const data = await transaction
          .select()
          .from(organizations)
          .where(filter)
          .orderBy(desc(organizations.createdAt), desc(organizations.id))
          .limit(filters.pageSize)
          .offset((filters.page - 1) * filters.pageSize);
        return pageResult(data.map(clientRecord), total, filters);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class GetClientQuery extends Query<Organization> {
  constructor(
    readonly actorId: string,
    readonly id: string,
  ) {
    super();
  }
}

@QueryHandler(GetClientQuery)
export class GetClientHandler implements IQueryHandler<GetClientQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, id }: GetClientQuery) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, clientManagers);
      const client = await transaction.query.organizations.findFirst({
        where: eq(organizations.id, id),
      });
      if (!client) throw new NotFoundException('Client not found');
      return clientRecord(client);
    });
  }
}
