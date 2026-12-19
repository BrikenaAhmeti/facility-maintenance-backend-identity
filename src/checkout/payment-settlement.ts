import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { calendarDate } from '../billing/billing-calendar';
import {
  canSettle,
  lockBillingAccount,
  nextTerm,
  subscriptionNotPayable,
  type BillingAccount,
} from '../billing/billing-store';
import {
  invoices,
  paymentAttempts,
  paymentResults,
  receipts,
  subscriptions,
  subscriptionTerms,
  type Invoice,
  type PaymentAttempt,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { identityEvents, registrationRequests } from '../database/identity-schema';
import { createRegistrationClient } from '../registration/registration-approval';
import { checkoutInvoice, checkoutStatus, initialInvoice } from './checkout-store';
import { TestPaymentAdapter } from './test-payment-adapter';

type Settlement = {
  status: 'processed' | 'duplicate' | 'ignored';
  checkout: Awaited<ReturnType<typeof checkoutStatus>>;
};

type Attempt = Pick<PaymentAttempt, 'id' | 'attemptNumber' | 'status' | 'method'>;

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

function paymentReference(requestId: string, invoice: Invoice, attempt: Attempt) {
  return {
    registrationRequestId: requestId,
    invoiceId: invoice.id,
    paymentAttemptId: attempt.id,
    amountCents: invoice.totalCents,
    currency: 'EUR' as const,
  };
}

@Injectable()
export class PaymentSettlement {
  constructor(private readonly keys: AuthKeys) {}

  async pay(
    transaction: AccountTransaction,
    account: BillingAccount,
    invoice: Invoice,
    attempt: Attempt,
    eventId: string,
    now: Date,
    firstStartsAt = now,
  ) {
    if (!canSettle(account, invoice) || attempt.status !== 'pending') {
      throw subscriptionNotPayable();
    }
    const { subscription } = account;
    const term = await nextTerm(transaction, subscription, invoice.periods, firstStartsAt);
    const renewing = invoice.sequence !== initialInvoice;
    if (renewing && invoice.renewalOn !== calendarDate(term.startsAt)) {
      throw subscriptionNotPayable();
    }

    let { request } = account;
    let organizationId = subscription.organizationId;
    if (!renewing) {
      const { client } = await createRegistrationClient(transaction, this.keys, request, now);
      organizationId = client.id;
      await transaction
        .update(subscriptions)
        .set({ status: 'active', organizationId })
        .where(eq(subscriptions.id, subscription.id));
      [request] = await transaction
        .update(registrationRequests)
        .set({ status: 'approved' })
        .where(eq(registrationRequests.id, request.id))
        .returning();
    }
    if (!organizationId) throw subscriptionNotPayable();

    await transaction
      .update(paymentAttempts)
      .set({ status: 'succeeded' })
      .where(eq(paymentAttempts.id, attempt.id));
    await transaction.update(invoices).set({ status: 'paid' }).where(eq(invoices.id, invoice.id));
    await transaction.insert(subscriptionTerms).values({
      invoiceId: invoice.id,
      startsAt: term.startsAt,
      endsAt: term.endsAt,
    });
    const [receipt] = await transaction
      .insert(receipts)
      .values({ invoiceId: invoice.id, attemptNumber: attempt.attemptNumber, issuedAt: now })
      .returning();
    const paid = {
      ...paymentReference(request.id, invoice, attempt),
      organizationId,
      receiptId: receipt.id,
    };
    await transaction.insert(identityEvents).values({
      eventId,
      occurredAt: now,
      event: renewing
        ? {
            type: 'SubscriptionRenewalPaid',
            data: {
              ...paid,
              subscriptionId: subscription.id,
              paidThrough: term.paidThrough,
              method: attempt.method,
            },
          }
        : { type: 'PaymentSucceeded', data: paid },
    });

    return { request, invoice: { ...invoice, status: 'paid' as const }, receipt, term };
  }

  async fail(
    transaction: AccountTransaction,
    account: BillingAccount,
    invoice: Invoice,
    attempt: Attempt,
    reason: 'cancelled' | 'declined',
    eventId: string,
    now: Date,
  ) {
    await transaction
      .update(paymentAttempts)
      .set({ status: reason === 'cancelled' ? 'cancelled' : 'failed' })
      .where(eq(paymentAttempts.id, attempt.id));
    const failure = { ...paymentReference(account.request.id, invoice, attempt), reason };
    const { subscription } = account;
    await transaction.insert(identityEvents).values({
      eventId,
      occurredAt: now,
      event:
        invoice.sequence !== initialInvoice && subscription.organizationId
          ? {
              type: 'SubscriptionRenewalFailed',
              data: {
                ...failure,
                subscriptionId: subscription.id,
                organizationId: subscription.organizationId,
              },
            }
          : { type: 'PaymentFailed', data: failure },
    });
  }
}

@CommandHandler(SettlePaymentCommand)
export class SettlePaymentHandler implements ICommandHandler<SettlePaymentCommand> {
  constructor(
    private readonly database: Database,
    private readonly settlement: PaymentSettlement,
    private readonly adapter: TestPaymentAdapter,
  ) {}

  async execute({ callback }: SettlePaymentCommand): Promise<Settlement> {
    const result = await this.adapter.verify(callback);

    return this.database.client.transaction(async (transaction) => {
      const [owner] = await transaction
        .select({ subscriptionId: invoices.subscriptionId })
        .from(invoices)
        .where(eq(invoices.id, result.invoiceId));
      if (!owner) throw callbackMismatch();

      const account = await lockBillingAccount(transaction, owner.subscriptionId);
      const [invoice] = await transaction
        .select()
        .from(invoices)
        .where(eq(invoices.id, result.invoiceId));
      const [attempt] = await transaction
        .select()
        .from(paymentAttempts)
        .where(
          and(
            eq(paymentAttempts.id, result.reference),
            eq(paymentAttempts.invoiceId, result.invoiceId),
            eq(paymentAttempts.method, 'test'),
          ),
        );
      if (
        !invoice ||
        !attempt ||
        invoice.currency !== 'EUR' ||
        result.currency !== 'EUR' ||
        invoice.totalCents !== result.amountCents
      ) {
        throw callbackMismatch();
      }

      const { subscription, request } = account;
      const response = (status: Settlement['status']) =>
        checkoutStatus(
          transaction,
          request,
          checkoutInvoice(invoice, subscription.billingPeriod),
        ).then((checkout) => ({ status, checkout }));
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
        return response('duplicate');
      }
      if (!canSettle(account, invoice) || attempt.status !== 'pending') return response('ignored');

      const now = new Date();
      if (result.outcome !== 'success') {
        await this.settlement.fail(
          transaction,
          account,
          invoice,
          attempt,
          result.outcome === 'cancel' ? 'cancelled' : 'declined',
          result.eventId,
          now,
        );
        return response('processed');
      }

      const paid = await this.settlement.pay(
        transaction,
        account,
        invoice,
        attempt,
        result.eventId,
        now,
      );
      return {
        status: 'processed',
        checkout: await checkoutStatus(
          transaction,
          paid.request,
          checkoutInvoice(paid.invoice, subscription.billingPeriod),
        ),
      };
    });
  }
}
