import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { isUUID } from 'class-validator';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { hashToken, type AccountTransaction } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { Database } from '../database/database';
import {
  identityEvents,
  invitations,
  organizations,
  registrationRequests,
  users,
  type IdentityEvent,
  type RegistrationRequest,
} from '../database/identity-schema';
import { emailInUse, lockRegistration } from './registration-commands';
import type { ReviewRegistrationDto } from './registration-dto';

const invitationLifetimeMs = 7 * 24 * 60 * 60_000;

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
    const [{ id: organizationId }] = await transaction
      .insert(organizations)
      .values({
        name: request.organizationName,
        type: request.organizationType,
        maintenanceMode: request.maintenanceMode,
        businessNumber: request.businessNumber,
        buildingName: request.buildingName,
        unitCount: request.unitCount,
      })
      .returning({ id: organizations.id });
    const [admin] = await transaction
      .insert(users)
      .values({
        organizationId,
        email: request.email.trim().toLowerCase(),
        fullName: request.fullName,
        phone: request.phone,
        language: request.language,
        role: 'client_admin',
        status: 'invited',
      })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (!admin) throw emailInUse();

    const invitationId = randomUUID();
    const expiresAt = new Date(now.getTime() + invitationLifetimeMs);
    await transaction.insert(invitations).values({
      id: invitationId,
      userId: admin.id,
      tokenHash: hashToken(this.keys.registrationInvitation(invitationId)),
      expiresAt,
    });
    return {
      type: 'RegistrationApproved',
      data: {
        registrationRequestId: request.id,
        organizationId,
        userId: admin.id,
        email: request.email,
        language: request.language,
        invitationId,
        expiresAt: expiresAt.toISOString(),
      },
    };
  }
}
