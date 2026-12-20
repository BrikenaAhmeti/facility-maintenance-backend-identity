import { ConflictException, ForbiddenException } from '@nestjs/common';
import { and, count, desc, eq, ne, sql } from 'drizzle-orm';
import { requireActiveOrganization, type AccountTransaction } from '../auth/account-store';
import { subscriptions } from '../database/checkout-schema';
import { users } from '../database/identity-schema';
import { planLimits, planVersions } from '../database/plan-catalog-schema';

export async function requireTechnicianSeat(transaction: AccountTransaction, orgId: string) {
  const { mode } = await requireActiveOrganization(transaction, orgId);
  if (mode !== 'self') {
    throw new ForbiddenException('Technician seats require a self-managed organization');
  }

  await transaction.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'identity:technician-seats:' + orgId}, 0))`,
  );
  const [plan] = await transaction
    .select({ mode: planVersions.maintenanceMode, maxTechnicians: planLimits.maxTechnicians })
    .from(subscriptions)
    .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
    .leftJoin(planLimits, eq(planLimits.planVersionId, planVersions.id))
    .where(and(eq(subscriptions.organizationId, orgId), eq(subscriptions.status, 'active')))
    .orderBy(desc(subscriptions.createdAt), desc(subscriptions.id))
    .limit(1);
  if (plan?.mode !== 'self') {
    throw new ForbiddenException({
      code: 'CLIENT_TECHNICIAN_PLAN_REQUIRED',
      message: 'An active self-managed subscription is required to add a technician',
    });
  }
  if (plan.maxTechnicians === null) return;

  const [{ total }] = await transaction
    .select({ total: count() })
    .from(users)
    .where(
      and(
        eq(users.organizationId, orgId),
        eq(users.role, 'client_technician'),
        ne(users.status, 'deactivated'),
      ),
    );
  if (total >= plan.maxTechnicians) {
    throw new ConflictException({
      code: 'CLIENT_TECHNICIAN_LIMIT_REACHED',
      message: 'All technician seats in the subscription are in use',
    });
  }
}
