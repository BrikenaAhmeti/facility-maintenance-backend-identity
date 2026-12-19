import { BadRequestException } from '@nestjs/common';
import { emailInUse, isOrganizationActive, type AccountTransaction } from '../auth/account-store';
import type { InvitationRecipientDto } from '../auth/auth-dto';
import type { AuthKeys } from '../auth/auth-keys';
import { createInvitation } from '../auth/invitation-store';
import {
  identityEvents,
  organizations,
  users,
  type ClientState,
  type Organization,
} from '../database/identity-schema';

export const clientManagers = ['platform_admin'] as const;

type ClientDetails = Pick<
  typeof organizations.$inferInsert,
  'name' | 'type' | 'maintenanceMode' | 'businessNumber' | 'buildingName' | 'unitCount'
>;

export function validateClientDetails({
  type,
  businessNumber,
  buildingName,
  unitCount,
}: ClientDetails) {
  if (type === 'business' && !businessNumber) {
    throw new BadRequestException('A business number is required for a business client');
  }
  if (type === 'building' && (!buildingName || !unitCount)) {
    throw new BadRequestException(
      'A building name and unit count are required for a building client',
    );
  }
}

export function clientRecord(client: Organization) {
  return {
    ...client,
    status: isOrganizationActive(client) ? ('active' as const) : ('suspended' as const),
    manualHold: client.status === 'suspended',
  };
}

export function clientState(client: Organization): ClientState {
  const { id, createdAt, billingSuspendedAt, ...details } = client;
  return {
    ...details,
    status: billingSuspendedAt ? 'suspended' : client.status,
    orgId: id,
    createdAt: createdAt.toISOString(),
  };
}

export function queueClientState(
  transaction: AccountTransaction,
  client: Organization,
  type: 'ClientUpdated' | 'ClientModeChanged' = 'ClientUpdated',
) {
  return transaction.insert(identityEvents).values({ event: { type, data: clientState(client) } });
}

export async function createClient(
  transaction: AccountTransaction,
  keys: AuthKeys,
  details: ClientDetails,
  { email, fullName, phone, language }: InvitationRecipientDto,
  now: Date,
) {
  const [client] = await transaction
    .insert(organizations)
    .values({ ...details, status: 'active' })
    .returning();
  const [admin] = await transaction
    .insert(users)
    .values({
      organizationId: client.id,
      email,
      fullName,
      phone,
      language,
      role: 'client_admin',
      status: 'invited',
    })
    .onConflictDoNothing()
    .returning();
  if (!admin) throw emailInUse();

  const invitation = await createInvitation(transaction, keys, admin.id, now);
  await queueClientState(transaction, client);
  return { client, admin, ...invitation };
}
