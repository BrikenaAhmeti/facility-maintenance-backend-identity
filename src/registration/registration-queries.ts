import { NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { count, desc, eq, ne } from 'drizzle-orm';
import { Database } from '../database/database';
import { registrationRequests, type RegistrationRequest } from '../database/identity-schema';
import { pageResult, type Page } from '../pagination';
import type { ListRegistrationsDto } from './registration-dto';

export class ListRegistrationsQuery extends Query<Page<RegistrationRequest>> {
  constructor(readonly filters: ListRegistrationsDto) {
    super();
  }
}

@QueryHandler(ListRegistrationsQuery)
export class ListRegistrationsHandler implements IQueryHandler<ListRegistrationsQuery> {
  constructor(private readonly database: Database) {}

  execute({ filters: { status, page, pageSize } }: ListRegistrationsQuery) {
    const filter =
      status === undefined
        ? ne(registrationRequests.status, 'awaiting_payment')
        : eq(registrationRequests.status, status);
    return this.database.client.transaction(
      async (transaction) => {
        const [{ total }] = await transaction
          .select({ total: count() })
          .from(registrationRequests)
          .where(filter);
        const data = await transaction
          .select()
          .from(registrationRequests)
          .where(filter)
          .orderBy(desc(registrationRequests.createdAt), desc(registrationRequests.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        return pageResult(data, total, { page, pageSize });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class GetRegistrationQuery extends Query<RegistrationRequest> {
  constructor(readonly id: string) {
    super();
  }
}

@QueryHandler(GetRegistrationQuery)
export class GetRegistrationHandler implements IQueryHandler<GetRegistrationQuery> {
  constructor(private readonly database: Database) {}

  async execute({ id }: GetRegistrationQuery) {
    const request = await this.database.client.query.registrationRequests.findFirst({
      where: eq(registrationRequests.id, id),
    });
    if (!request) throw new NotFoundException('Registration request not found');
    return request;
  }
}
