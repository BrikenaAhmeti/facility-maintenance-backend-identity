import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { userRecord, type UserRecord } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { queueUserInvitation } from '../auth/invitation-store';
import { dayAfter } from '../billing/billing-calendar';
import { createInitialInvoice } from '../billing/billing-store';
import { clientAccessGrants } from '../database/checkout-schema';
import { Database } from '../database/database';
import {
  organizations,
  registrationRequests,
  type Organization,
} from '../database/identity-schema';
import {
  issueVerification,
  reserveRegistrationEmail,
  type VerificationReceipt,
} from '../registration/registration-commands';
import {
  bindRegistrationQuote,
  readBuyerQuote,
  sitesFromQuote,
  supportsCheckout,
} from '../registration/registration-quote';
import { requireUserAccess } from '../users/user-management-access';
import type { CreateClientDto, UpdateClientDto } from './client-dto';
import { queueClientSnapshots, queueMemberAccess } from './client-snapshots';
import {
  clientManagers,
  clientRecord,
  createClient,
  queueClientState,
  validateClientDetails,
} from './client-store';

type CreatedClient =
  | (Organization & { admin: UserRecord; accessGrant: typeof clientAccessGrants.$inferSelect })
  | (VerificationReceipt & { subscriptionId: string; invoiceId: string });

export class CreateClientCommand extends Command<CreatedClient> {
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

  execute({
    actorId,
    input: { admin: recipient, quoteId, billingPeriod, grant, ...details },
  }: CreateClientCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, clientManagers);
      validateClientDetails(details);
      if ((!quoteId && !grant) || (grant && (quoteId || billingPeriod))) {
        throw new BadRequestException({
          code: 'CLIENT_PAYMENT_OR_GRANT_REQUIRED',
          message: 'Choose a payable quote or a dated access grant',
        });
      }
      const now = new Date();
      await reserveRegistrationEmail(transaction, recipient.email);
      if (quoteId) {
        const quote = await readBuyerQuote(transaction, quoteId, recipient.email, now);
        const [request] = await transaction
          .insert(registrationRequests)
          .values({
            ...recipient,
            organizationName: details.name,
            organizationType: details.type,
            maintenanceMode: details.maintenanceMode,
            businessNumber: details.businessNumber,
            buildingName: details.buildingName,
            unitCount: details.unitCount,
            sites: sitesFromQuote(quote),
            status: 'awaiting_payment',
            reviewedBy: actorId,
            reviewedAt: now,
          })
          .returning();
        await bindRegistrationQuote(transaction, request.id, quoteId, billingPeriod ?? 'monthly');
        if (!(await supportsCheckout(transaction, request))) {
          throw new UnprocessableEntityException({
            code: 'REGISTRATION_QUOTE_NOT_PAYABLE',
            message: 'Choose a payable quote for this client type and maintenance mode',
          });
        }
        const { subscription, invoice } = await createInitialInvoice(transaction, request);
        const verification = await issueVerification(transaction, this.keys, request, now);
        await queueAudit(
          transaction,
          {
            actor: actorId,
            action: 'client.create',
            target: { type: 'registration', id: request.id },
            changedFields: ['status'],
          },
          now,
        );
        return { ...verification, subscriptionId: subscription.id, invoiceId: invoice.id };
      }
      if (!grant) throw new BadRequestException('A dated access grant is required');
      const expiresAt = dayAfter(grant.validThrough);
      if (expiresAt <= now) {
        throw new BadRequestException({
          code: 'CLIENT_GRANT_EXPIRED',
          message: 'The grant must cover the current date or a later date',
        });
      }
      const { client, admin, invitationId } = await createClient(
        transaction,
        this.keys,
        details,
        recipient,
        now,
      );
      const [accessGrant] = await transaction
        .insert(clientAccessGrants)
        .values({
          organizationId: client.id,
          grantedBy: actorId,
          reason: grant.reason,
          grantedAt: now,
          expiresAt,
        })
        .returning();
      await queueUserInvitation(transaction, admin, invitationId, now);
      await queueClientSnapshots(transaction, client.id, now);
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: client.id,
          action: 'client.grant_access',
          target: { type: 'client', id: client.id },
          changedFields: ['accessGrant'],
        },
        now,
      );
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: client.id,
          action: 'user.invite',
          target: { type: 'user', id: admin.id },
          changedFields: ['role', 'status'],
        },
        now,
      );
      return { ...client, admin: userRecord(admin), accessGrant };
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
      if (
        changes.maintenanceMode !== undefined &&
        changes.maintenanceMode !== client.maintenanceMode
      ) {
        throw new ConflictException({
          code: 'SUBSCRIPTION_CHANGE_REQUIRED',
          message: 'Change maintenance mode through the subscription renewal flow',
        });
      }

      const {
        name = client.name,
        type = client.type,
        businessNumber = client.businessNumber,
        buildingName = client.buildingName,
        unitCount = client.unitCount,
        status = client.status,
      } = changes;
      const fields = {
        name,
        type,
        businessNumber,
        buildingName,
        unitCount,
        status,
      };
      const changedFields = (Object.keys(fields) as (keyof typeof fields)[]).filter(
        (key) => fields[key] !== client[key],
      );
      if (!changedFields.length) return clientRecord(client);
      if (
        type !== client.type ||
        businessNumber !== client.businessNumber ||
        buildingName !== client.buildingName ||
        unitCount !== client.unitCount
      ) {
        validateClientDetails({ ...fields, maintenanceMode: client.maintenanceMode });
      }

      const [updated] = await transaction
        .update(organizations)
        .set(fields)
        .where(eq(organizations.id, id))
        .returning();
      await queueClientState(transaction, updated);
      if (status !== client.status) await queueMemberAccess(transaction, updated, new Date());
      await queueClientSnapshots(transaction, id);
      const action =
        status === client.status
          ? 'client.update'
          : status === 'suspended'
            ? 'client.hold'
            : 'client.release_hold';
      await queueAudit(transaction, {
        actor: actorId,
        clientId: id,
        action,
        target: { type: 'client', id },
        changedFields,
      });
      return clientRecord(updated);
    });
  }
}
