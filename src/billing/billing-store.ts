import {
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { checkoutLines, initialInvoice, preparePaymentAttempt } from '../checkout/checkout-store';
import {
  invoiceLines,
  invoices,
  subscriptions,
  subscriptionTerms,
  type Invoice,
  type Subscription,
} from '../database/checkout-schema';
import { organizations, type RegistrationRequest } from '../database/identity-schema';
import type { Quote } from '../database/quote-schema';
import { lockRegistration } from '../registration/registration-commands';
import { readRegistrationQuote } from '../registration/registration-quote';
import { calendarDate, paidThrough, renewalDeadlines, termEnd } from './billing-calendar';

export type BillingAccount = { subscription: Subscription; request: RegistrationRequest };

export async function lockBillingAccount(
  transaction: AccountTransaction,
  subscriptionId: string,
  organizationId?: string,
): Promise<BillingAccount> {
  const [owner] = await transaction
    .select({ registrationRequestId: subscriptions.registrationRequestId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.id, subscriptionId),
        organizationId ? eq(subscriptions.organizationId, organizationId) : undefined,
      ),
    );
  if (!owner) throw new NotFoundException('Subscription not found');

  const request = await lockRegistration(transaction, owner.registrationRequestId);
  const [subscription] = await transaction
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.id, subscriptionId))
    .for('update');
  if (!request || !subscription) throw new NotFoundException('Subscription not found');
  return { subscription, request };
}

export function subscriptionNotPayable() {
  return new ConflictException({
    code: 'SUBSCRIPTION_NOT_PAYABLE',
    message: 'This subscription cannot accept a payment',
  });
}

export function canSettle({ subscription, request }: BillingAccount, invoice: Invoice) {
  if (invoice.status !== 'pending' || subscription.cancelAt) return false;
  if (invoice.sequence === initialInvoice) {
    return (
      !subscription.organizationId &&
      subscription.status === 'pending' &&
      request.status === 'awaiting_payment'
    );
  }
  return (
    Boolean(subscription.organizationId) &&
    subscription.status === 'active' &&
    request.status === 'approved'
  );
}

export async function readTerm(transaction: AccountTransaction, subscriptionId: string) {
  const [term] = await transaction
    .select({
      sequence: invoices.sequence,
      startsAt: subscriptionTerms.startsAt,
      endsAt: subscriptionTerms.endsAt,
    })
    .from(subscriptionTerms)
    .innerJoin(invoices, eq(subscriptionTerms.invoiceId, invoices.id))
    .where(eq(invoices.subscriptionId, subscriptionId))
    .orderBy(desc(invoices.sequence))
    .limit(1);
  return term;
}

export async function nextTerm(
  transaction: AccountTransaction,
  subscription: Subscription,
  periods: number,
  firstStartsAt: Date,
  restartAt?: Date,
) {
  const annual = subscription.billingPeriod === 'annual';
  if (annual && periods !== 1) {
    throw new UnprocessableEntityException({
      code: 'INVALID_BILLING_PERIODS',
      message: 'An annual subscription accepts one term per payment',
    });
  }

  const latest = await readTerm(transaction, subscription.id);
  const startsAt = restartAt ?? latest?.endsAt ?? firstStartsAt;
  let anchor = restartAt ?? subscription.anchorAt ?? latest?.startsAt ?? startsAt;
  if (!restartAt && !subscription.anchorAt && latest && latest.sequence > initialInvoice) {
    const [first] = await transaction
      .select({ startsAt: subscriptionTerms.startsAt })
      .from(subscriptionTerms)
      .innerJoin(invoices, eq(subscriptionTerms.invoiceId, invoices.id))
      .where(eq(invoices.subscriptionId, subscription.id))
      .orderBy(asc(invoices.sequence))
      .limit(1);
    anchor = first.startsAt;
  }
  const endsAt = termEnd(anchor, startsAt, annual ? 12 : periods);
  return {
    startsAt,
    endsAt,
    paidThrough: paidThrough(endsAt),
    renewalOn: latest ? calendarDate(latest.endsAt) : null,
  };
}

export async function findInvoice(
  transaction: AccountTransaction,
  subscriptionId: string,
  renewalOn: string | null,
) {
  const [invoice] = await transaction
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.subscriptionId, subscriptionId),
        renewalOn === null
          ? eq(invoices.sequence, initialInvoice)
          : eq(invoices.renewalOn, renewalOn),
      ),
    );
  return invoice;
}

function invoicePricing(
  quote: Quote,
  request: RegistrationRequest,
  period: Subscription['billingPeriod'],
  periods: number,
) {
  if (!request.sites?.length) {
    throw new InternalServerErrorException('The registration has no accepted service sites');
  }
  const totalCents =
    period === 'annual' ? quote.annualTotalCents : quote.monthlyTotalCents * periods;
  if (totalCents > 2_147_483_647 || totalCents <= 0) {
    throw new UnprocessableEntityException({
      code: 'INVOICE_TOTAL_OUT_OF_RANGE',
      message: 'The invoice total is outside the supported range',
    });
  }
  const lines = checkoutLines(quote, request.sites, period === 'annual' ? 10 : periods);
  if (lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0) !== totalCents) {
    throw new InternalServerErrorException('The invoice lines do not match the quote total');
  }
  return { totalCents, lines, currency: quote.snapshot.currency };
}

export async function priceInvoice(
  transaction: AccountTransaction,
  { subscription, request }: BillingAccount,
  periods: number,
) {
  const accepted = await readRegistrationQuote(transaction, request.id);
  if (!accepted) throw new InternalServerErrorException('The subscription has no accepted quote');
  return invoicePricing(accepted.quote, request, subscription.billingPeriod, periods);
}

export async function saveInvoice(
  transaction: AccountTransaction,
  subscriptionId: string,
  renewalOn: string | null,
  periods: number,
  price: ReturnType<typeof invoicePricing>,
  existing?: Invoice,
) {
  if (existing?.periods === periods) return existing;

  const { currency, totalCents, lines } = price;
  let invoice: Invoice;
  if (existing) {
    [invoice] = await transaction
      .update(invoices)
      .set({ periods, totalCents })
      .where(eq(invoices.id, existing.id))
      .returning();
  } else {
    const [latest] = await transaction
      .select({ sequence: invoices.sequence })
      .from(invoices)
      .where(eq(invoices.subscriptionId, subscriptionId))
      .orderBy(desc(invoices.sequence))
      .limit(1);
    [invoice] = await transaction
      .insert(invoices)
      .values({
        subscriptionId,
        sequence: (latest?.sequence ?? 0) + 1,
        renewalOn,
        periods,
        currency,
        totalCents,
      })
      .returning();
  }
  await transaction
    .insert(invoiceLines)
    .values(lines.map((line) => ({ ...line, invoiceId: invoice.id })))
    .onConflictDoUpdate({
      target: [invoiceLines.invoiceId, invoiceLines.position],
      set: { unitPriceCents: sql`excluded.unit_price_cents` },
    });
  return invoice;
}

export async function createInitialInvoice(
  transaction: AccountTransaction,
  request: RegistrationRequest,
) {
  const accepted = await readRegistrationQuote(transaction, request.id);
  if (!accepted) throw new InternalServerErrorException('The registration has no accepted quote');
  const { quote, billingPeriod } = accepted;
  const [subscription] = await transaction
    .insert(subscriptions)
    .values({
      registrationRequestId: request.id,
      planVersionId: quote.planVersionId,
      billingPeriod,
    })
    .returning();
  const price = invoicePricing(quote, request, billingPeriod, 1);
  const invoice = await saveInvoice(transaction, subscription.id, null, 1, price);
  await preparePaymentAttempt(transaction, invoice.id, 'test');
  return { subscription, invoice };
}

export async function openRenewalInvoice(
  transaction: AccountTransaction,
  account: BillingAccount,
  renewalOn: string,
) {
  const { subscription } = account;
  const existing = await findInvoice(transaction, subscription.id, renewalOn);
  if (existing) return existing;
  if (subscription.status !== 'active' || subscription.cancelAt) throw subscriptionNotPayable();
  const term = await readTerm(transaction, subscription.id);
  if (!term || calendarDate(term.endsAt) !== renewalOn) {
    throw new ConflictException({
      code: 'RENEWAL_DATE_CHANGED',
      message: 'Refresh the subscription to get the next renewal date',
    });
  }
  const price = await priceInvoice(transaction, account, 1);
  return saveInvoice(transaction, subscription.id, renewalOn, 1, price);
}

export async function billingSuspension(transaction: AccountTransaction, orgId: string | null) {
  if (!orgId) return null;
  const [client] = await transaction
    .select({ billingSuspendedAt: organizations.billingSuspendedAt })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return client?.billingSuspendedAt ?? null;
}

export function subscriptionState(
  subscription: Subscription,
  term?: Awaited<ReturnType<typeof readTerm>>,
  billingSuspendedAt: Date | null = null,
) {
  const { id, organizationId, billingPeriod, cancelAt } = subscription;
  return {
    id,
    organizationId,
    billingPeriod,
    status: cancelAt && cancelAt <= new Date() ? 'cancelled' : subscription.status,
    cancelAt,
    billingSuspendedAt,
    graceEndsAt: term && !cancelAt ? renewalDeadlines(term.endsAt).graceEndsAt : null,
    paidThrough: term ? paidThrough(term.endsAt) : null,
    renewalOn:
      term && subscription.status === 'active' && !cancelAt ? calendarDate(term.endsAt) : null,
  };
}
