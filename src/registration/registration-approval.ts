import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import type { AuthKeys } from '../auth/auth-keys';
import { createClient } from '../clients/client-store';
import { identityEvents, type RegistrationRequest } from '../database/identity-schema';

export async function createRegistrationClient(
  transaction: AccountTransaction,
  keys: AuthKeys,
  request: RegistrationRequest,
  now: Date,
) {
  const created = await createClient(
    transaction,
    keys,
    {
      name: request.organizationName,
      type: request.organizationType,
      maintenanceMode: request.maintenanceMode,
      businessNumber: request.businessNumber,
      buildingName: request.buildingName,
      unitCount: request.unitCount,
    },
    {
      email: request.email.trim().toLowerCase(),
      fullName: request.fullName,
      phone: request.phone,
      language: request.language,
    },
    now,
  );
  const { client, admin, invitationId, expiresAt } = created;
  await transaction.insert(identityEvents).values({
    occurredAt: now,
    event: {
      type: 'RegistrationApproved',
      data: {
        registrationRequestId: request.id,
        organizationId: client.id,
        userId: admin.id,
        email: request.email,
        language: request.language,
        invitationId,
        expiresAt: expiresAt.toISOString(),
      },
    },
  });
  await queueAudit(
    transaction,
    {
      actor: request.reviewedBy ?? undefined,
      clientId: client.id,
      action: 'user.invite',
      target: { type: 'user', id: admin.id },
      changedFields: ['role', 'status'],
    },
    now,
  );
  return created;
}
