import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq } from 'drizzle-orm';
import { AuthKeys } from '../auth/auth-keys';
import {
  invoices,
  paymentAttempts,
  paymentResults,
  receipts,
  subscriptions,
  subscriptionTerms,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { identityEvents, registrationRequests } from '../database/identity-schema';
import { createRegistrationClient } from '../registration/registration-approval';
import { lockRegistration } from '../registration/registration-commands';
import { checkoutStatus, findCheckoutInvoice, initialInvoice } from './checkout-store';
import { TestPaymentAdapter } from './test-payment-adapter';

type Settlement = {
  status: 'processed' | 'duplicate' | 'ignored';
  checkout: Awaited<ReturnType<typeof checkoutStatus>>;
};

export class SettlePaymentCommand extends Command<Settlement> {
  constructor(readonly callback: string) {
    super();
  }
}

function callbackMismatch() {
  return new UnprocessableEntityException({
    code: 'PAYMENT_CALLBACK_MISMATCH',
    message: 'The payment does not match the invoice or payment attempt',
  });
}

function paidTermEnd(startsAt: Date, annual: boolean) {
  const end = new Date(startsAt);
  end.setUTCMonth(end.getUTCMonth() + (annual ? 12 : 1), 1);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0));
  end.setUTCDate(Math.min(startsAt.getUTCDate(), lastDay.getUTCDate()));
  return end;
}

@CommandHandler(SettlePaymentCommand)
export class SettlePaymentHandler implements ICommandHandler<SettlePaymentCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
    private readonly adapter: TestPaymentAdapter,
  ) {}

  async execute({ callback }: SettlePaymentCommand): Promise<Settlement> {
    const result = await this.adapter.verify(callback);

    return this.database.client.transaction(async (transaction) => {
      const [owner] = await transaction
        .select({ requestId: subscriptions.registrationRequestId })
        .from(invoices)
        .innerJoin(subscriptions, eq(subscriptions.id, invoices.subscriptionId))
        .where(and(eq(invoices.id, result.invoiceId), eq(invoices.sequence, initialInvoice)));
      if (!owner) throw callbackMismatch();

      const request = await lockRegistration(transaction, owner.requestId);
      if (!request) throw callbackMismatch();

      const invoice = await findCheckoutInvoice(transaction, request.id, true);
      const [attempt] = await transaction
        .select()
        .from(paymentAttempts)
        .where(
          and(
            eq(paymentAttempts.id, result.reference),
            eq(paymentAttempts.invoiceId, result.invoiceId),
          ),
        );
      if (
        !invoice ||
        !attempt ||
        invoice.id !== result.invoiceId ||
        invoice.currency !== 'EUR' ||
        result.currency !== 'EUR' ||
        invoice.totalCents !== result.amountCents
      ) {
        throw callbackMismatch();
      }

      const [recorded] = await transaction
        .insert(paymentResults)
        .values({ eventId: result.eventId, paymentAttemptId: attempt.id, outcome: result.outcome })
        .onConflictDoNothing({ target: paymentResults.eventId })
        .returning({ eventId: paymentResults.eventId });
      if (!recorded) {
        const [previous] = await transaction
          .select()
          .from(paymentResults)
          .where(eq(paymentResults.eventId, result.eventId));
        if (previous?.paymentAttemptId !== attempt.id || previous.outcome !== result.outcome) {
          throw new ConflictException({
            code: 'PAYMENT_EVENT_CONFLICT',
            message: 'The payment event was already used for a different result',
          });
        }
        return {
          status: 'duplicate',
          checkout: await checkoutStatus(transaction, request, invoice),
        };
      }
      if (
        invoice.status !== 'pending' ||
        request.status !== 'awaiting_payment' ||
        attempt.status !== 'pending'
      ) {
        return { status: 'ignored', checkout: await checkoutStatus(transaction, request, invoice) };
      }

      const now = new Date();
      const payment = {
        registrationRequestId: request.id,
        invoiceId: invoice.id,
        paymentAttemptId: attempt.id,
        amountCents: invoice.totalCents,
        currency: 'EUR' as const,
      };
      if (result.outcome !== 'success') {
        const cancelled = result.outcome === 'cancel';
        await transaction
          .update(paymentAttempts)
          .set({ status: cancelled ? 'cancelled' : 'failed' })
          .where(eq(paymentAttempts.id, attempt.id));
        await transaction.insert(identityEvents).values({
          eventId: result.eventId,
          occurredAt: now,
          event: {
            type: 'PaymentFailed',
            data: { ...payment, reason: cancelled ? 'cancelled' : 'declined' },
          },
        });
        return {
          status: 'processed',
          checkout: await checkoutStatus(transaction, request, invoice),
        };
      }

      const { client } = await createRegistrationClient(transaction, this.keys, request, now);
      await transaction
        .update(paymentAttempts)
        .set({ status: 'succeeded' })
        .where(eq(paymentAttempts.id, attempt.id));
      await transaction.update(invoices).set({ status: 'paid' }).where(eq(invoices.id, invoice.id));
      await transaction
        .update(subscriptions)
        .set({ status: 'active', organizationId: client.id })
        .where(eq(subscriptions.id, invoice.subscriptionId));
      await transaction.insert(subscriptionTerms).values({
        invoiceId: invoice.id,
        startsAt: now,
        endsAt: paidTermEnd(now, invoice.billingPeriod === 'annual'),
      });
      const [receipt] = await transaction
        .insert(receipts)
        .values({ invoiceId: invoice.id, attemptNumber: attempt.attemptNumber, issuedAt: now })
        .returning({ id: receipts.id });
      const [approved] = await transaction
        .update(registrationRequests)
        .set({ status: 'approved' })
        .where(eq(registrationRequests.id, request.id))
        .returning();
      await transaction.insert(identityEvents).values({
        eventId: result.eventId,
        occurredAt: now,
        event: {
          type: 'PaymentSucceeded',
          data: { ...payment, organizationId: client.id, receiptId: receipt.id },
        },
      });

      return {
        status: 'processed',
        checkout: await checkoutStatus(transaction, approved, { ...invoice, status: 'paid' }),
      };
    });
  }
}
