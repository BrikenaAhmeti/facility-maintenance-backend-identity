import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Command, CommandHandler, type CommandBus, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { isOrganizationActive, type AccountTransaction } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import {
  canSettle,
  lockBillingAccount,
  nextTerm,
  readTerm,
  requireInvoicePlanChange,
  subscriptionNotPayable,
  type BillingAccount,
} from '../billing/billing-store';
import { applySubscriptionChange } from '../billing/subscription-change-policy';
import { hasMissedReminder, markRenewalReminder, renewalNotice } from '../billing/renewal-notices';
import { queueClientSnapshots, queueMemberAccess } from '../clients/client-snapshots';
import { queueClientState } from '../clients/client-store';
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
import { identityEvents, organizations, registrationRequests } from '../database/identity-schema';
import { createRegistrationClient } from '../registration/registration-approval';
import { checkoutInvoice, checkoutStatus } from './checkout-store';
import { TestPaymentAdapter, type PaymentOutcome } from './test-payment-adapter';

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

export async function simulateInvoicePayment(
  commands: CommandBus,
  adapter: TestPaymentAdapter,
  invoice: Settlement['checkout']['invoice'],
  outcome?: PaymentOutcome,
) {
  if (!outcome || !invoice || invoice.paymentAttempt?.status !== 'pending') return;
  const callback = await adapter.simulate(
    {
      invoiceId: invoice.id,
      reference: invoice.paymentAttempt.id,
      amountCents: invoice.totalCents,
      currency: invoice.currency,
    },
    outcome,
  );
  return commands.execute(new SettlePaymentCommand(callback));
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

  private async markPaid(
    transaction: AccountTransaction,
    invoice: Invoice,
    attempt: Attempt,
    now: Date,
  ) {
    await transaction
      .update(paymentAttempts)
      .set({ status: 'succeeded' })
      .where(eq(paymentAttempts.id, attempt.id));
    await transaction.update(invoices).set({ status: 'paid' }).where(eq(invoices.id, invoice.id));
    const [receipt] = await transaction
      .insert(receipts)
      .values({ invoiceId: invoice.id, attemptNumber: attempt.attemptNumber, issuedAt: now })
      .returning();
    return receipt;
  }

  async payExtras(
    transaction: AccountTransaction,
    account: BillingAccount,
    invoice: Invoice,
    attempt: Attempt,
    eventId: string,
    now: Date,
  ) {
    const { subscription, request } = account;
    if (
      !canSettle(account, invoice) ||
      attempt.status !== 'pending' ||
      !subscription.organizationId
    )
      throw subscriptionNotPayable();
    if (invoice.kind === 'plan_change') {
      const change = await requireInvoicePlanChange(transaction, subscription, invoice, now);
      if (!change) throw subscriptionNotPayable();
      await applySubscriptionChange(transaction, subscription, change, now);
      await queueClientSnapshots(transaction, subscription.organizationId, now);
    }
    const receipt = await this.markPaid(transaction, invoice, attempt, now);
    await transaction.insert(identityEvents).values({
      eventId,
      occurredAt: now,
      event: {
        type: 'PaymentSucceeded',
        data: {
          ...paymentReference(request.id, invoice, attempt),
          organizationId: subscription.organizationId,
          receiptId: receipt.id,
        },
      },
    });
    return { request, invoice: { ...invoice, status: 'paid' as const } };
  }

  async pay(
    transaction: AccountTransaction,
    account: BillingAccount,
    invoice: Invoice,
    attempt: Attempt,
    eventId: string,
    now: Date,
    firstStartsAt = now,
  ) {
    if (
      !canSettle(account, invoice) ||
      attempt.status !== 'pending' ||
      (invoice.kind !== 'initial' && invoice.kind !== 'renewal')
    ) {
      throw subscriptionNotPayable();
    }
    const { subscription } = account;
    const renewing = invoice.kind === 'renewal';
    const [client] =
      renewing && subscription.organizationId
        ? await transaction
            .select()
            .from(organizations)
            .where(eq(organizations.id, subscription.organizationId))
            .for('update')
        : [];
    const previousTerm = renewing ? await readTerm(transaction, subscription.id) : undefined;
    const term = await nextTerm(
      transaction,
      subscription,
      invoice.periods,
      firstStartsAt,
      client?.billingSuspendedAt ? now : undefined,
    );
    if (renewing && (!client || !previousTerm || invoice.renewalOn !== term.renewalOn)) {
      throw subscriptionNotPayable();
    }
    const change =
      renewing && (await requireInvoicePlanChange(transaction, subscription, invoice, now));
    if (change) await applySubscriptionChange(transaction, subscription, change, now);

    let { request } = account;
    let organizationId = subscription.organizationId;
    if (!renewing) {
      const created = await createRegistrationClient(transaction, this.keys, request, now);
      organizationId = created.client.id;
      await transaction
        .update(subscriptions)
        .set({
          status: 'active',
          organizationId,
          ownerId: created.admin.id,
          anchorAt: term.startsAt,
        })
        .where(eq(subscriptions.id, subscription.id));
      [request] = await transaction
        .update(registrationRequests)
        .set({ status: 'approved' })
        .where(eq(registrationRequests.id, request.id))
        .returning();
    }
    if (!organizationId) throw subscriptionNotPayable();

    await transaction.insert(subscriptionTerms).values({
      invoiceId: invoice.id,
      startsAt: term.startsAt,
      endsAt: term.endsAt,
    });
    const receipt = await this.markPaid(transaction, invoice, attempt, now);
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

    if (client?.billingSuspendedAt) {
      await transaction
        .update(subscriptions)
        .set({ anchorAt: term.startsAt })
        .where(eq(subscriptions.id, subscription.id));
      const [restored] = await transaction
        .update(organizations)
        .set({ billingSuspendedAt: null })
        .where(eq(organizations.id, client.id))
        .returning();
      await queueClientState(transaction, restored);
      await queueMemberAccess(transaction, restored, now);
      await queueAudit(
        transaction,
        {
          clientId: organizationId,
          action: 'client.release_billing_hold',
          target: { type: 'client', id: organizationId },
          changedFields: ['billingSuspendedAt'],
        },
        now,
      );
    }
    if (
      client &&
      previousTerm &&
      (client.billingSuspendedAt ||
        (await hasMissedReminder(transaction, subscription.id, previousTerm.endsAt))) &&
      (await markRenewalReminder(
        transaction,
        {
          subscriptionId: subscription.id,
          dueAt: previousTerm.endsAt,
          kind: 'restored',
        },
        now,
      ))
    ) {
      const notice = await renewalNotice(transaction, account, invoice, previousTerm.endsAt);
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: 'SubscriptionAccessRestored',
          data: {
            ...notice,
            accessActive: isOrganizationActive({ ...client, billingSuspendedAt: null }),
            manualHold: client.status === 'suspended',
            paidThrough: term.paidThrough,
          },
        },
      });
    }
    await queueClientSnapshots(transaction, organizationId, now);

    return {
      request,
      invoice: { ...invoice, status: 'paid' as const },
      organizationId,
      receipt,
      term,
    };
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
    const previousTerm =
      invoice.kind === 'renewal' ? await readTerm(transaction, subscription.id) : undefined;
    await transaction.insert(identityEvents).values({
      eventId,
      occurredAt: now,
      event:
        previousTerm && subscription.organizationId
          ? {
              type: 'SubscriptionRenewalFailed',
              data: {
                ...failure,
                ...(await renewalNotice(transaction, account, invoice, previousTerm.endsAt)),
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

      const payment = [transaction, account, invoice, attempt, result.eventId, now] as const;
      const paid =
        invoice.kind === 'work_order' || invoice.kind === 'plan_change'
          ? await this.settlement.payExtras(...payment)
          : await this.settlement.pay(...payment);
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
