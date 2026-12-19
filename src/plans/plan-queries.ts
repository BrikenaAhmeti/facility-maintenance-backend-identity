import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, eq, exists } from 'drizzle-orm';
import { Database } from '../database/database';
import { planSegments, planVersions } from '../database/plan-catalog-schema';
import { requireUserAccess } from '../users/user-management-access';
import type { PlanFiltersDto } from './plan-dto';
import { planAdmins, readPlan, readPlans, type PlanRecord } from './plan-store';

export class ListPlansQuery extends Query<PlanRecord[]> {
  constructor(readonly filters: PlanFiltersDto) {
    super();
  }
}

@QueryHandler(ListPlansQuery)
export class ListPlansHandler implements IQueryHandler<ListPlansQuery> {
  constructor(private readonly database: Database) {}

  execute({ filters: { mode, segment } }: ListPlansQuery) {
    return this.database.client.transaction(
      (transaction) => {
        const matchesSegment =
          segment &&
          exists(
            transaction
              .select({ code: planSegments.segmentCode })
              .from(planSegments)
              .where(
                and(
                  eq(planSegments.planVersionId, planVersions.id),
                  eq(planSegments.segmentCode, segment),
                ),
              ),
          );
        return readPlans(
          transaction,
          and(
            eq(planVersions.status, 'published'),
            mode ? eq(planVersions.maintenanceMode, mode) : undefined,
            matchesSegment || undefined,
          ),
          segment,
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class ListPlanVersionsQuery extends Query<PlanRecord[] | PlanRecord> {
  constructor(
    readonly actorId: string,
    readonly id?: string,
  ) {
    super();
  }
}

@QueryHandler(ListPlanVersionsQuery)
export class ListPlanVersionsHandler implements IQueryHandler<ListPlanVersionsQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, id }: ListPlanVersionsQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        await requireUserAccess(transaction, actorId, planAdmins, false);
        return id ? readPlan(transaction, id) : readPlans(transaction);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
