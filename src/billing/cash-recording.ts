import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { eq, sql, sum } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import { preparePaymentAttempt } from '../checkout/checkout-store';
import { PaymentSettlement } from '../checkout/payment-settlement';
import {
  cashCorrections,
  cashPayments,
  cashRecordingPermissions,
  invoices,
  subscriptions,
  type CashCorrection,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { users } from '../database/identity-schema';
import { requireUserAccess } from '../users/user-management-access';
import { requireCashAccess } from './billing-access';
import { calendarDate, dateStart } from './billing-calendar';
import type { CashCorrectionDto, CashPreviewDto, RecordCashDto } from './billing-dto';
import {
  canSettle,
  billingSuspension,
  findInvoice,
  lockBillingAccount,
  nextTerm,
  priceInvoice,
  priceRenewal,
  readTerm,
  saveInvoice,
  subscriptionNotPayable,
  type BillingAccount,
} from './billing-store';

async function cashTerms(
  transaction: AccountTransaction,
  account: BillingAccount,
  periods: number,
  collectedOn: string,
  recordBlocked = false,
) {
  const { subscription, request } = account;
  if (
    subscription.cancelAt ||
    !(
      (subscription.status === 'pending' && request.status === 'awaiting_payment') ||
      (subscription.status === 'active' && request.status === 'approved')
    )
  ) {
    throw subscriptionNotPayable();
  }
  if (collectedOn > calendarDate(new Date())) {
    throw new UnprocessableEntityException({
      code: 'CASH_DATE_IN_FUTURE',
      message: 'Collection date cannot be in the future',
    });
  }
  const suspendedAt = await billingSuspension(transaction, subscription.organizationId);
  const term = await nextTerm(
    transaction,
    subscription,
    periods,
    dateStart(collectedOn),
    suspendedAt ? new Date() : undefined,
  );
  const previous = term.renewalOn && (await readTerm(transaction, subscription.id));
  const { price, planChangeId } = previous
    ? await priceRenewal(transaction, account, previous.endsAt, periods, new Date(), recordBlocked)
    : { price: await priceInvoice(transaction, account, periods), planChangeId: undefined };
  const startsOn = calendarDate(term.startsAt);
  const renewalOn = term.renewalOn;
  return {
    price,
    planChangeId,
    renewalOn,
    preview: {
      subscriptionId: subscription.id,
      billingPeriod: subscription.billingPeriod,
      periods,
      collectedOn,
      startsOn,
      endsAt: term.endsAt,
      paidThrough: term.paidThrough,
      currency: price.currency,
      amountCents: price.totalCents,
    },
  };
}

type CashPreview = Awaited<ReturnType<typeof cashTerms>>['preview'];

export class PreviewCashQuery extends Query<CashPreview> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
    readonly input: CashPreviewDto,
  ) {
    super();
  }
}

@QueryHandler(PreviewCashQuery)
export class PreviewCashHandler implements IQueryHandler<PreviewCashQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId, input }: PreviewCashQuery) {
    return this.database.client.transaction(async (transaction) => {
      await requireCashAccess(transaction, actorId);
      const account = await lockBillingAccount(transaction, subscriptionId);
      const collectedOn = input.collectedOn ?? calendarDate(new Date());
      const { preview } = await cashTerms(transaction, account, input.periods, collectedOn);
      await queueAudit(transaction, {
        actor: actorId,
        clientId: account.subscription.organizationId,
        action: 'billing.preview_cash',
        target: { type: 'subscription', id: subscriptionId },
      });
      return preview;
    });
  }
}

function referenceInUse() {
  return new ConflictException({
    code: 'CASH_REFERENCE_IN_USE',
    message: 'This cash reference has already been recorded',
  });
}

type CashSettlement = CashPreview & { invoiceId: string; receiptId: string; reference: string };

export class RecordCashCommand extends Command<CashSettlement> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
    readonly input: RecordCashDto,
  ) {
    super();
  }
}

@CommandHandler(RecordCashCommand)
export class RecordCashHandler implements ICommandHandler<RecordCashCommand> {
  constructor(
    private readonly database: Database,
    private readonly settlement: PaymentSettlement,
  ) {}

  execute({ actorId, subscriptionId, input }: RecordCashCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireCashAccess(transaction, actorId);
      const account = await lockBillingAccount(transaction, subscriptionId);
      const [duplicate] = await transaction
        .select({ invoiceId: cashPayments.invoiceId })
        .from(cashPayments)
        .where(sql`lower(${cashPayments.reference}) = lower(${input.reference})`);
      if (duplicate) throw referenceInUse();

      const { preview, price, renewalOn, planChangeId } = await cashTerms(
        transaction,
        account,
        input.periods,
        input.collectedOn,
        true,
      );
      if (input.startsOn !== preview.startsOn) {
        throw new ConflictException({
          code: 'CASH_TERM_CHANGED',
          message: 'Refresh the cash preview to get the current payment dates',
        });
      }
      if (input.amountCents !== preview.amountCents) {
        throw new UnprocessableEntityException({
          code: 'CASH_AMOUNT_MISMATCH',
          message: 'Cash received must match the invoice total',
        });
      }
      const existing = await findInvoice(transaction, subscriptionId, renewalOn);
      if (existing && !canSettle(account, existing)) throw subscriptionNotPayable();

      const invoice = await saveInvoice(
        transaction,
        subscriptionId,
        renewalOn,
        input.periods,
        price,
        existing,
        { kind: renewalOn ? 'renewal' : 'initial', planChangeId },
      );
      const attempt = await preparePaymentAttempt(transaction, invoice.id, 'cash');
      const now = new Date();
      const paid = await this.settlement.pay(
        transaction,
        account,
        invoice,
        attempt,
        randomUUID(),
        now,
        dateStart(input.collectedOn),
      );
      const [recorded] = await transaction
        .insert(cashPayments)
        .values({
          invoiceId: invoice.id,
          collectorId: actorId,
          amountCents: invoice.totalCents,
          reference: input.reference,
          collectedOn: input.collectedOn,
          paidThrough: paid.term.paidThrough,
          recordedAt: now,
        })
        .onConflictDoNothing()
        .returning({ reference: cashPayments.reference });
      if (!recorded) throw referenceInUse();
      await queueAudit(
        transaction,
        {
          actor: actorId,
          clientId: paid.organizationId,
          action: 'billing.record_cash',
          target: { type: 'invoice', id: invoice.id },
          changedFields: ['status', 'cashPayment', 'paidThrough'],
        },
        now,
      );
      return {
        ...preview,
        invoiceId: invoice.id,
        receiptId: paid.receipt.id,
        reference: recorded.reference,
      };
    });
  }
}

export class CorrectCashCommand extends Command<CashCorrection> {
  constructor(
    readonly actorId: string,
    readonly invoiceId: string,
    readonly input: CashCorrectionDto,
  ) {
    super();
  }
}

@CommandHandler(CorrectCashCommand)
export class CorrectCashHandler implements ICommandHandler<CorrectCashCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, invoiceId, input }: CorrectCashCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireCashAccess(transaction, actorId);
      const [payment] = await transaction
        .select({
          amountCents: cashPayments.amountCents,
          organizationId: subscriptions.organizationId,
        })
        .from(cashPayments)
        .innerJoin(invoices, eq(invoices.id, cashPayments.invoiceId))
        .innerJoin(subscriptions, eq(subscriptions.id, invoices.subscriptionId))
        .where(eq(cashPayments.invoiceId, invoiceId))
        .for('update', { of: cashPayments });
      if (!payment) throw new NotFoundException('Cash payment not found');

      const [{ total }] = await transaction
        .select({ total: sum(cashCorrections.deltaCents) })
        .from(cashCorrections)
        .where(eq(cashCorrections.invoiceId, invoiceId));
      const balance = payment.amountCents + Number(total ?? 0) + input.deltaCents;
      if (balance < 0 || balance > 2_147_483_647) {
        throw new UnprocessableEntityException({
          code: 'CASH_CORRECTION_OUT_OF_RANGE',
          message: 'The corrected cash total is outside the supported range',
        });
      }
      const [entry] = await transaction
        .insert(cashCorrections)
        .values({ ...input, invoiceId, recordedBy: actorId })
        .returning();
      await queueAudit(transaction, {
        actor: actorId,
        clientId: payment.organizationId,
        action: input.deltaCents < 0 ? 'billing.reverse_cash' : 'billing.correct_cash',
        target: { type: 'invoice', id: invoiceId },
        changedFields: ['cashCorrections'],
      });
      return entry;
    });
  }
}

type Permission = typeof cashRecordingPermissions.$inferSelect;

export class SetCashPermissionCommand extends Command<Permission> {
  constructor(
    readonly actorId: string,
    readonly userId: string,
    readonly granted: boolean,
  ) {
    super();
  }
}

@CommandHandler(SetCashPermissionCommand)
export class SetCashPermissionHandler implements ICommandHandler<SetCashPermissionCommand> {
  constructor(private readonly database: Database) {}

  execute({ actorId, userId, granted }: SetCashPermissionCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireUserAccess(transaction, actorId, ['platform_admin']);
      const [staff] = await transaction
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('share');
      if (
        !staff ||
        staff.organizationId ||
        (staff.role !== 'dispatcher' && staff.role !== 'our_technician')
      ) {
        throw new NotFoundException('Platform staff member not found');
      }
      const audit = { granted, changedBy: actorId, changedAt: new Date() };
      const [permission] = await transaction
        .insert(cashRecordingPermissions)
        .values({ userId, ...audit })
        .onConflictDoUpdate({ target: cashRecordingPermissions.userId, set: audit })
        .returning();
      await queueAudit(
        transaction,
        {
          actor: actorId,
          action: 'user.record_cash_permission',
          target: { type: 'user', id: userId },
          changedFields: ['recordCash'],
        },
        audit.changedAt,
      );
      return permission;
    });
  }
}
