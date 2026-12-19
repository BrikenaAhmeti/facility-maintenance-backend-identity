import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { cashRecordingPermissions, type Subscription } from '../database/checkout-schema';
import type { User } from '../database/identity-schema';
import { requireUserAccess } from '../users/user-management-access';

export const billingRoles = ['platform_admin', 'client_admin'] as const;
export const collectionStaff = ['dispatcher', 'our_technician'] as const;
export const cashRoles = ['platform_admin', ...collectionStaff] as const;

export function requireBillingScope(actor: User, organizationId: Subscription['organizationId']) {
  if (
    actor.role !== 'platform_admin' &&
    (!organizationId || organizationId !== actor.organizationId)
  ) {
    throw new NotFoundException('Billing record not found');
  }
}

export async function requireCashAccess(transaction: AccountTransaction, actorId: string) {
  const { actor } = await requireUserAccess(transaction, actorId, cashRoles);
  if (actor.role === 'platform_admin') return;
  const [permission] = await transaction
    .select({ granted: cashRecordingPermissions.granted })
    .from(cashRecordingPermissions)
    .where(eq(cashRecordingPermissions.userId, actor.id))
    .for('share');
  if (!permission?.granted) {
    throw new ForbiddenException({
      code: 'RECORD_CASH_REQUIRED',
      message: 'Cash recording permission is required',
    });
  }
}
