import { ConflictException, InternalServerErrorException } from '@nestjs/common';
import { Command, CommandBus, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import {
  invoiceLines,
  invoices,
  paymentAttempts,
  subscriptions,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { lockRegistration } from '../registration/registration-commands';
import { quoteTotal, readRegistrationQuote } from '../registration/registration-quote';
import { invalidCheckoutCredential, requireCheckoutCredential } from './checkout-credential';
import {
  checkoutLines,
  checkoutStatus,
  findCheckoutInvoice,
  initialInvoice,
  latestPaymentAttempt,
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
          const attempt = await latestPaymentAttempt(transaction, existing.id);
          if (attempt?.status === 'failed' || attempt?.status === 'cancelled') {
            await transaction.insert(paymentAttempts).values({
              invoiceId: existing.id,
              attemptNumber: attempt.attemptNumber + 1,
            });
          }
        }
        return checkoutStatus(transaction, request, existing);
      }
      if (request.status !== 'awaiting_payment') {
        throw new ConflictException({
          code: 'CHECKOUT_NOT_AVAILABLE',
          message: 'This registration is not awaiting payment',
        });
      }

      const accepted = await readRegistrationQuote(transaction, request.id);
      if (!accepted || !request.sites?.length) {
        throw new InternalServerErrorException('The registration has no accepted quote or sites');
      }
      const { quote, billingPeriod } = accepted;
      const annual = billingPeriod === 'annual';
      const totalCents = quoteTotal(quote, billingPeriod);
      const lines = checkoutLines(quote, request.sites, annual);
      if (
        lines.reduce((total, line) => total + line.quantity * line.unitPriceCents, 0) !== totalCents
      ) {
        throw new InternalServerErrorException('The invoice lines do not match the quote total');
      }

      const [subscription] = await transaction
        .insert(subscriptions)
        .values({
          registrationRequestId: request.id,
          planVersionId: quote.planVersionId,
          billingPeriod,
        })
        .returning({ id: subscriptions.id });
      const [invoice] = await transaction
        .insert(invoices)
        .values({
          subscriptionId: subscription.id,
          sequence: initialInvoice,
          currency: quote.snapshot.currency,
          totalCents,
        })
        .returning({
          id: invoices.id,
          subscriptionId: invoices.subscriptionId,
          status: invoices.status,
          currency: invoices.currency,
          totalCents: invoices.totalCents,
        });
      await transaction
        .insert(invoiceLines)
        .values(lines.map((line) => ({ ...line, invoiceId: invoice.id })));
      await transaction.insert(paymentAttempts).values({ invoiceId: invoice.id, attemptNumber: 1 });

      return checkoutStatus(transaction, request, { ...invoice, billingPeriod });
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
