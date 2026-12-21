import { NotFoundException } from '@nestjs/common';
import { Command, CommandBus, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { checkoutInvoice, checkoutStatus, preparePaymentAttempt } from '../checkout/checkout-store';
import { simulateInvoicePayment } from '../checkout/payment-settlement';
import { TestPaymentAdapter, type PaymentOutcome } from '../checkout/test-payment-adapter';
import { queueClientSnapshots } from '../clients/client-snapshots';
import {
  invoices,
  paymentAttempts,
  subscriptionChanges,
  subscriptions,
  type Invoice,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { requireUserAccess } from '../users/user-management-access';
import { billingRoles, requireBillingScope } from './billing-access';
import {
  canSettle,
  billingSuspension,
  lockBillingAccount,
  openRenewalInvoice,
  readTerm,
  requireInvoicePlanChange,
  subscriptionNotPayable,
  subscriptionState,
} from './billing-store';

type PaymentRequest = { subscriptionId: string; renewalOn: string } | { invoiceId: string };
type InvoiceCheckout = NonNullable<Awaited<ReturnType<typeof checkoutStatus>>['invoice']>;

export class PaySubscriptionCommand extends Command<InvoiceCheckout> {
  constructor(
    readonly actorId: string,
    readonly payment: PaymentRequest,
    readonly testOutcome?: PaymentOutcome,
  ) {
    super();
  }
}

@CommandHandler(PaySubscriptionCommand)
export class PaySubscriptionHandler implements ICommandHandler<PaySubscriptionCommand> {
  constructor(
    private readonly database: Database,
    private readonly commands: CommandBus,
    private readonly adapter: TestPaymentAdapter,
  ) {}

  async execute({ actorId, payment, testOutcome }: PaySubscriptionCommand) {
    if (testOutcome) this.adapter.requireAvailable();
    const pending = await this.database.client.transaction(async (transaction) => {
      const { actor } = await requireUserAccess(transaction, actorId, billingRoles, false);
      const [existing] =
        'invoiceId' in payment
          ? await transaction.select().from(invoices).where(eq(invoices.id, payment.invoiceId))
          : [];
      const subscriptionId =
        'subscriptionId' in payment ? payment.subscriptionId : existing?.subscriptionId;
      if (!subscriptionId) throw new NotFoundException('Invoice not found');

      const account = await lockBillingAccount(
        transaction,
        subscriptionId,
        actor.organizationId ?? undefined,
      );
      const { subscription, request } = account;
      requireBillingScope(actor, subscription.organizationId);
      let invoice: Invoice | undefined;
      if ('renewalOn' in payment) {
        invoice = await openRenewalInvoice(transaction, account, payment.renewalOn);
      } else {
        [invoice] = await transaction
          .select()
          .from(invoices)
          .where(eq(invoices.id, payment.invoiceId));
        if (invoice?.kind === 'renewal' && invoice.status === 'pending' && invoice.renewalOn)
          invoice = await openRenewalInvoice(transaction, account, invoice.renewalOn);
      }
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.status !== 'paid') {
        if (!canSettle(account, invoice)) throw subscriptionNotPayable();
        if (invoice.kind === 'plan_change')
          await requireInvoicePlanChange(transaction, subscription, invoice, new Date());
        await preparePaymentAttempt(transaction, invoice.id, 'test');
      }
      const checkout = await checkoutStatus(
        transaction,
        request,
        checkoutInvoice(invoice, subscription.billingPeriod),
      );
      return checkout.invoice!;
    });

    const result = await simulateInvoicePayment(this.commands, this.adapter, pending, testOutcome);
    return result?.checkout.invoice ?? pending;
  }
}

export class CancelSubscriptionCommand extends Command<ReturnType<typeof subscriptionState>> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
  ) {
    super();
  }
}

@CommandHandler(CancelSubscriptionCommand)
export class CancelSubscriptionHandler implements ICommandHandler<CancelSubscriptionCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId }: CancelSubscriptionCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { actor } = await requireUserAccess(transaction, actorId, billingRoles);
      const { subscription } = await lockBillingAccount(
        transaction,
        subscriptionId,
        actor.organizationId ?? undefined,
      );
      requireBillingScope(actor, subscription.organizationId);
      const term = await readTerm(transaction, subscriptionId);
      const suspendedAt = await billingSuspension(transaction, subscription.organizationId);
      if (subscription.cancelAt) return subscriptionState(subscription, term, suspendedAt);
      if (!term || subscription.status !== 'active') throw subscriptionNotPayable();

      const pending = await transaction
        .update(invoices)
        .set({ status: 'void' })
        .where(
          and(
            eq(invoices.subscriptionId, subscriptionId),
            eq(invoices.status, 'pending'),
            ne(invoices.kind, 'work_order'),
          ),
        )
        .returning({ id: invoices.id });
      if (pending.length) {
        await transaction
          .update(paymentAttempts)
          .set({ status: 'cancelled' })
          .where(
            and(
              inArray(
                paymentAttempts.invoiceId,
                pending.map(({ id }) => id),
              ),
              eq(paymentAttempts.status, 'pending'),
            ),
          );
      }
      await transaction
        .update(subscriptionChanges)
        .set({ state: 'superseded' })
        .where(
          and(
            eq(subscriptionChanges.subscriptionId, subscriptionId),
            inArray(subscriptionChanges.state, ['awaiting_payment', 'scheduled']),
          ),
        );
      await transaction
        .update(subscriptions)
        .set({ cancelAt: term.endsAt })
        .where(eq(subscriptions.id, subscriptionId));
      await queueClientSnapshots(transaction, subscription.organizationId);
      return subscriptionState({ ...subscription, cancelAt: term.endsAt }, term, suspendedAt);
    });
  }
}
