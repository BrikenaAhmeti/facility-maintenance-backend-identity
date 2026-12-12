import { NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { count, desc, eq } from 'drizzle-orm';
import { Database } from '../database/database';
import { registrationRequests, type RegistrationRequest } from '../database/identity-schema';
import type { ListRegistrationsDto } from './registration-dto';

type RegistrationPage = {
  data: RegistrationRequest[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

export class ListRegistrationsQuery extends Query<RegistrationPage> {
  constructor(readonly filters: ListRegistrationsDto) {
    super();
  }
}

@QueryHandler(ListRegistrationsQuery)
export class ListRegistrationsHandler implements IQueryHandler<ListRegistrationsQuery> {
  constructor(private readonly database: Database) {}

  execute({ filters: { status, page, pageSize } }: ListRegistrationsQuery) {
    const filter = status === undefined ? undefined : eq(registrationRequests.status, status);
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
        return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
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
