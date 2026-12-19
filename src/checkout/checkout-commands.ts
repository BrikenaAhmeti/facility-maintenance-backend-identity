import { ConflictException } from '@nestjs/common';
import { Command, CommandBus, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { createInitialInvoice } from '../billing/billing-store';
import { Database } from '../database/database';
import { lockRegistration } from '../registration/registration-commands';
import { invalidCheckoutCredential, requireCheckoutCredential } from './checkout-credential';
import {
  checkoutInvoice,
  checkoutStatus,
  findCheckoutInvoice,
  preparePaymentAttempt,
} from './checkout-store';
import { SettlePaymentCommand } from './payment-settlement';
import { TestPaymentAdapter, type PaymentOutcome } from './test-payment-adapter';

export class StartCheckoutCommand extends Command<Awaited<ReturnType<typeof checkoutStatus>>> {
  constructor(
    readonly registrationRequestId: string,
    readonly credential: string,
    readonly testOutcome?: PaymentOutcome,
  ) {
    super();
  }
}

@CommandHandler(StartCheckoutCommand)
export class StartCheckoutHandler implements ICommandHandler<StartCheckoutCommand> {
  constructor(
    private readonly database: Database,
    private readonly commands: CommandBus,
    private readonly adapter: TestPaymentAdapter,
  ) {}

  async execute({ registrationRequestId, credential, testOutcome }: StartCheckoutCommand) {
    if (testOutcome) this.adapter.requireAvailable();
    const checkout = await this.database.client.transaction(async (transaction) => {
      const request = await lockRegistration(transaction, registrationRequestId);
      if (!request) throw invalidCheckoutCredential();
      await requireCheckoutCredential(transaction, request.id, credential);

      const existing = await findCheckoutInvoice(transaction, request.id);
      if (existing) {
        if (request.status === 'awaiting_payment' && existing.status === 'pending') {
          await preparePaymentAttempt(transaction, existing.id, 'test');
        }
        return checkoutStatus(transaction, request, existing);
      }
      if (request.status !== 'awaiting_payment') {
        throw new ConflictException({
          code: 'CHECKOUT_NOT_AVAILABLE',
          message: 'This registration is not awaiting payment',
        });
      }

      const { subscription, invoice } = await createInitialInvoice(transaction, request);
      return checkoutStatus(
        transaction,
        request,
        checkoutInvoice(invoice, subscription.billingPeriod),
      );
    });

    const invoice = checkout.invoice;
    if (!testOutcome || invoice?.paymentAttempt?.status !== 'pending') return checkout;

    const callback = await this.adapter.simulate(
      {
        invoiceId: invoice.id,
        reference: invoice.paymentAttempt.id,
        amountCents: invoice.totalCents,
        currency: invoice.currency,
      },
      testOutcome,
    );
    const result = await this.commands.execute(new SettlePaymentCommand(callback));
    return result.checkout;
  }
}
