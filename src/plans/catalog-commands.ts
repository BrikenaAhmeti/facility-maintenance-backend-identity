import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { Database } from '../database/database';
import { cities, customerSegments } from '../database/plan-catalog-schema';
import { requireUserAccess } from '../users/user-management-access';
import type {
  CreateCatalogEntryDto,
  CreateSegmentDto,
  UpdateCatalogEntryDto,
  UpdateSegmentDto,
} from './plan-dto';
import { planAdmins } from './plan-store';

type CatalogEntry = typeof cities.$inferSelect | typeof customerSegments.$inferSelect;
type CatalogName = 'cities' | 'segments';

type CatalogChange =
  | { type: 'createCity'; input: CreateCatalogEntryDto }
  | { type: 'createSegment'; input: CreateSegmentDto }
  | { type: 'updateCity'; code: string; input: UpdateCatalogEntryDto }
  | { type: 'updateSegment'; code: string; input: UpdateSegmentDto };

export class EditCatalogCommand extends Command<CatalogEntry> {
  constructor(
    readonly actorId: string,
    readonly change: CatalogChange,
  ) {
    super();
  }
}

@CommandHandler(EditCatalogCommand)
export class EditCatalogHandler implements ICommandHandler<EditCatalogCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, change }: EditCatalogCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, planAdmins);
      if (change.type === 'createCity' || change.type === 'createSegment') {
        const [entry] =
          change.type === 'createCity'
            ? await transaction
                .insert(cities)
                .values(change.input)
                .onConflictDoNothing()
                .returning()
            : await transaction
                .insert(customerSegments)
                .values(change.input)
                .onConflictDoNothing()
                .returning();
        if (!entry) throw new ConflictException('Catalog code is already in use');
        return entry;
      }

      if (Object.values(change.input).every((value) => value === undefined)) {
        throw new BadRequestException('Provide a catalog change');
      }
      const [entry] =
        change.type === 'updateCity'
          ? await transaction
              .update(cities)
              .set(change.input)
              .where(eq(cities.code, change.code))
              .returning()
          : await transaction
              .update(customerSegments)
              .set(change.input)
              .where(eq(customerSegments.code, change.code))
              .returning();
      if (!entry) throw new NotFoundException('Catalog entry not found');
      return entry;
    });
  }
}

export class ListCatalogQuery extends Query<CatalogEntry[]> {
  constructor(readonly catalog: CatalogName) {
    super();
  }
}

@QueryHandler(ListCatalogQuery)
export class ListCatalogHandler implements IQueryHandler<ListCatalogQuery> {
  constructor(private readonly database: Database) {}

  execute({ catalog }: ListCatalogQuery) {
    return catalog === 'cities'
      ? this.database.client.select().from(cities).orderBy(cities.code)
      : this.database.client.select().from(customerSegments).orderBy(customerSegments.code);
  }
}
