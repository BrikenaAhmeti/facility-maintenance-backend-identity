import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { isUUID } from 'class-validator';
import { and, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { createClient } from '../clients/client-store';
import { Database } from '../database/database';
import {
  identityEvents,
  registrationRequests,
  users,
  type IdentityEvent,
  type RegistrationRequest,
} from '../database/identity-schema';
import { lockRegistration } from './registration-commands';
import type { ReviewRegistrationDto } from './registration-dto';

export class ReviewRegistrationCommand extends Command<RegistrationRequest> {
  constructor(
    readonly id: string,
    readonly reviewerId: string,
    readonly review: ReviewRegistrationDto,
  ) {
    super();
  }
}

@CommandHandler(ReviewRegistrationCommand)
export class ReviewRegistrationHandler implements ICommandHandler<ReviewRegistrationCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ id, reviewerId, review }: ReviewRegistrationCommand) {
    if (!isUUID(reviewerId)) throw new ForbiddenException('Platform administrator required');

    return this.database.client.transaction(async (transaction) => {
      const [reviewer] = await transaction
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.id, reviewerId),
            eq(users.role, 'platform_admin'),
            eq(users.status, 'active'),
          ),
        )
        .for('share');
      if (!reviewer) throw new ForbiddenException('Platform administrator required');

      const request = await lockRegistration(transaction, id);
      if (!request) throw new NotFoundException('Registration request not found');
      if (request.status !== 'pending') {
        throw new ConflictException({
          code: 'REGISTRATION_NOT_PENDING',
          message: 'Registration is not pending review',
        });
      }

      const now = new Date();
      const reason = review.reason ?? null;
      let event: IdentityEvent;
      if (review.decision === 'approve') {
        event = await this.approve(transaction, request, now);
      } else {
        if (!reason?.trim()) throw new BadRequestException('A rejection reason is required');
        event = {
          type: 'RegistrationRejected',
          data: { email: request.email, language: request.language, reason },
        };
      }

      const [updated] = await transaction
        .update(registrationRequests)
        .set({
          status: review.decision === 'approve' ? 'approved' : 'rejected',
          reviewedBy: reviewer.id,
          reviewedAt: now,
          reason,
        })
        .where(eq(registrationRequests.id, id))
        .returning();
      await transaction.insert(identityEvents).values({ occurredAt: now, event });
      return updated;
    });
  }

  private async approve(
    transaction: AccountTransaction,
    request: RegistrationRequest,
    now: Date,
  ): Promise<IdentityEvent> {
    const { client, admin, invitationId, expiresAt } = await createClient(
      transaction,
      this.keys,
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
    return {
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
    };
  }
}
