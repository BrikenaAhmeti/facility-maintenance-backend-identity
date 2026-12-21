import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { isUUID } from 'class-validator';
import { and, eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { AuthKeys } from '../auth/auth-keys';
import { registrationQuotes } from '../database/checkout-schema';
import { Database } from '../database/database';
import {
  identityEvents,
  registrationRequests,
  users,
  type RegistrationRequest,
} from '../database/identity-schema';
import { issueVerification, latestVerification, lockRegistration } from './registration-commands';
import type { ReviewRegistrationDto } from './registration-dto';
import {
  assertQuoteSites,
  bindRegistrationQuote,
  quoteTotal,
  readBuyerQuote,
  readRegistrationQuote,
  sitesFromQuote,
} from './registration-quote';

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
      const approving = review.decision === 'approve';
      let sites = request.sites;
      if (approving) {
        const accepted = await readRegistrationQuote(transaction, id);
        const quote =
          review.quoteId && review.quoteId !== accepted?.quote.id
            ? await readBuyerQuote(transaction, review.quoteId, request.email, now)
            : accepted?.quote;
        if (!quote) {
          throw new UnprocessableEntityException({
            code: 'REGISTRATION_QUOTE_REQUIRED',
            message: 'A buyer quote is required to approve this registration for payment',
          });
        }
        const period = review.billingPeriod ?? accepted?.billingPeriod ?? 'monthly';
        if (
          quote.snapshot.maintenanceMode !== request.maintenanceMode ||
          quoteTotal(quote, period) <= 0
        ) {
          throw new UnprocessableEntityException({
            code: 'REGISTRATION_QUOTE_NOT_PAYABLE',
            message: 'Approval requires a payable quote for the requested maintenance mode',
          });
        }
        if (!sites?.length) sites = sitesFromQuote(quote);
        assertQuoteSites(quote, sites);
        if (accepted?.quote.id !== quote.id) {
          if (accepted) {
            await transaction
              .delete(registrationQuotes)
              .where(eq(registrationQuotes.registrationRequestId, id));
          }
          await bindRegistrationQuote(transaction, id, quote.id, period);
        } else if (accepted.billingPeriod !== period) {
          await transaction
            .update(registrationQuotes)
            .set({ billingPeriod: period })
            .where(eq(registrationQuotes.registrationRequestId, id));
        }
      } else {
        if (!reason?.trim()) throw new BadRequestException('A rejection reason is required');
        await transaction.insert(identityEvents).values({
          occurredAt: now,
          event: {
            type: 'RegistrationRejected',
            data: { email: request.email, language: request.language, reason },
          },
        });
      }

      const [updated] = await transaction
        .update(registrationRequests)
        .set({
          status: approving ? 'awaiting_payment' : 'rejected',
          ...(approving && { sites }),
          reviewedBy: reviewer.id,
          reviewedAt: now,
          reason,
        })
        .where(eq(registrationRequests.id, id))
        .returning();
      if (approving) {
        const previous = await latestVerification(transaction, id);
        await issueVerification(
          transaction,
          this.keys,
          updated,
          now,
          previous && this.keys.verificationCode(previous.id),
        );
      }
      await queueAudit(
        transaction,
        {
          actor: reviewer.id,
          action: 'registration.review',
          target: { type: 'registration', id },
          changedFields: approving ? ['status', 'sites'] : ['status', 'reason'],
        },
        now,
      );
      return updated;
    });
  }
}
