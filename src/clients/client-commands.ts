import { NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { userRecord, type UserRecord } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { queueUserInvitation } from '../auth/invitation-store';
import { Database } from '../database/database';
import { organizations, type Organization } from '../database/identity-schema';
import { requireUserAccess } from '../users/user-management-access';
import type { CreateClientDto, UpdateClientDto } from './client-dto';
import {
  clientManagers,
  createClient,
  queueClientState,
  validateClientDetails,
} from './client-store';

export class CreateClientCommand extends Command<Organization & { admin: UserRecord }> {
  constructor(
    readonly actorId: string,
    readonly input: CreateClientDto,
  ) {
    super();
  }
}

@CommandHandler(CreateClientCommand)
export class CreateClientHandler implements ICommandHandler<CreateClientCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ actorId, input: { admin: recipient, ...details } }: CreateClientCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, clientManagers);
      validateClientDetails(details);
      const now = new Date();
      const { client, admin, invitationId } = await createClient(
        transaction,
        this.keys,
        details,
        recipient,
        now,
      );
      await queueUserInvitation(transaction, admin, invitationId, now);
      return { ...client, admin: userRecord(admin) };
    });
  }
}

type ClientChanges = UpdateClientDto & Partial<Pick<Organization, 'maintenanceMode' | 'status'>>;

export class UpdateClientCommand extends Command<Organization> {
  constructor(
    readonly actorId: string,
    readonly id: string,
    readonly changes: ClientChanges,
  ) {
    super();
  }
}

@CommandHandler(UpdateClientCommand)
export class UpdateClientHandler implements ICommandHandler<UpdateClientCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, id, changes }: UpdateClientCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, clientManagers);
      const [client] = await transaction
        .select()
        .from(organizations)
        .where(eq(organizations.id, id))
        .for('update');
      if (!client) throw new NotFoundException('Client not found');

      const {
        name = client.name,
        type = client.type,
        businessNumber = client.businessNumber,
        buildingName = client.buildingName,
        unitCount = client.unitCount,
        maintenanceMode = client.maintenanceMode,
        status = client.status,
      } = changes;
      const fields = {
        name,
        type,
        businessNumber,
        buildingName,
        unitCount,
        maintenanceMode,
        status,
      };
      const changed = (Object.keys(fields) as (keyof typeof fields)[]).some(
        (key) => fields[key] !== client[key],
      );
      if (!changed) return client;
      if (
        type !== client.type ||
        businessNumber !== client.businessNumber ||
        buildingName !== client.buildingName ||
        unitCount !== client.unitCount
      ) {
        validateClientDetails(fields);
      }

      const [updated] = await transaction
        .update(organizations)
        .set(fields)
        .where(eq(organizations.id, id))
        .returning();
      await queueClientState(
        transaction,
        updated,
        maintenanceMode !== client.maintenanceMode ? 'ClientModeChanged' : 'ClientUpdated',
      );
      return updated;
    });
  }
}
