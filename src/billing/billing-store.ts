import {
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import {
  checkoutLines,
  initialInvoice,
  preparePaymentAttempt,
  readInvoiceLines,
} from '../checkout/checkout-store';
import {
  invoiceLines,
  invoices,
  paymentAttempts,
  subscriptionChanges,
  subscriptions,
  subscriptionTerms,
  type Invoice,
  type Subscription,
  type SubscriptionSelection,
} from '../database/checkout-schema';
import { organizations, type RegistrationRequest } from '../database/identity-schema';
import { lockRegistration } from '../registration/registration-commands';
import { readRegistrationQuote } from '../registration/registration-quote';
import { calendarDate, paidThrough, renewalDeadlines, termEnd } from './billing-calendar';
import { planChangeBlocked, subscriptionChangeBlock } from './subscription-change-policy';
import { readSubscriptionSelection } from './subscription-selection';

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
  if (invoice.status !== 'pending') return false;
  if (invoice.kind === 'work_order') {
    return Boolean(subscription.organizationId) && request.status === 'approved';
  }
  if (subscription.cancelAt) return false;
  if (invoice.kind === 'initial') {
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
      periods: invoices.periods,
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

export function paidTermsAfter(transaction: AccountTransaction, subscriptionId: string, now: Date) {
  return transaction
    .select({
      startsAt: subscriptionTerms.startsAt,
      endsAt: subscriptionTerms.endsAt,
      periods: invoices.periods,
    })
    .from(subscriptionTerms)
    .innerJoin(invoices, eq(invoices.id, subscriptionTerms.invoiceId))
    .where(
      and(
        eq(invoices.subscriptionId, subscriptionId),
        sql`${subscriptionTerms.endsAt} > ${now.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(subscriptionTerms.startsAt));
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

export function invoicePricing(
  { pricing, sites }: SubscriptionSelection,
  period: Subscription['billingPeriod'],
  periods: number,
) {
  if (!sites.length) {
    throw new InternalServerErrorException('The registration has no accepted service sites');
  }
  const totalCents =
    period === 'annual' ? pricing.annualTotalCents : pricing.monthlyTotalCents * periods;
  if (totalCents > 2_147_483_647 || totalCents <= 0) {
    throw new UnprocessableEntityException({
      code: 'INVOICE_TOTAL_OUT_OF_RANGE',
      message: 'The invoice total is outside the supported range',
    });
  }
  const lines = checkoutLines(pricing, sites, period === 'annual' ? 10 : periods);
  if (lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0) !== totalCents) {
    throw new InternalServerErrorException('The invoice lines do not match the quote total');
  }
  return { totalCents, lines, currency: pricing.snapshot.currency };
}

export async function priceInvoice(
  transaction: AccountTransaction,
  { subscription }: BillingAccount,
  periods: number,
) {
  const accepted = await readSubscriptionSelection(transaction, subscription);
  if (!accepted) throw new InternalServerErrorException('The subscription has no accepted quote');
  return invoicePricing(accepted, subscription.billingPeriod, periods);
}

type InvoicePrice = ReturnType<typeof invoicePricing>;
type InvoiceDetails = { kind: Invoice['kind']; planChangeId?: string };

export function cancelInvoiceAttempt(transaction: AccountTransaction, invoiceId: string) {
  return transaction
    .update(paymentAttempts)
    .set({ status: 'cancelled' })
    .where(and(eq(paymentAttempts.invoiceId, invoiceId), eq(paymentAttempts.status, 'pending')));
}

export async function saveInvoice(
  transaction: AccountTransaction,
  subscriptionId: string,
  renewalOn: string | null,
  periods: number,
  price: InvoicePrice,
  existing?: Invoice,
  { kind, planChangeId }: InvoiceDetails = { kind: renewalOn ? 'renewal' : 'initial' },
) {
  const { currency, totalCents, lines } = price;
  let invoice: Invoice;
  if (existing) {
    if (
      existing.periods === periods &&
      existing.totalCents === totalCents &&
      existing.planChangeId === (planChangeId ?? null)
    ) {
      const saved = await readInvoiceLines(transaction, existing.id);
      if (
        saved.length === lines.length &&
        saved.every((line, index) => {
          const next = lines[index];
          return (
            line.code === next.code &&
            line.siteRef === (next.siteRef ?? null) &&
            line.quantity === next.quantity &&
            line.unitPriceCents === next.unitPriceCents
          );
        })
      )
        return existing;
    }
    await cancelInvoiceAttempt(transaction, existing.id);
    [invoice] = await transaction
      .update(invoices)
      .set({ periods, totalCents, planChangeId: planChangeId ?? null })
      .where(eq(invoices.id, existing.id))
      .returning();
    await transaction.execute(
      sql`delete from ${invoiceLines} where ${invoiceLines.invoiceId} = ${invoice.id}`,
    );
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
        kind,
        planChangeId,
        renewalOn,
        periods,
        currency,
        totalCents,
      })
      .returning();
  }
  await transaction
    .insert(invoiceLines)
    .values(lines.map((line) => ({ ...line, invoiceId: invoice.id })));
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
  const price = invoicePricing({ pricing: quote, sites: request.sites ?? [] }, billingPeriod, 1);
  const invoice = await saveInvoice(transaction, subscription.id, null, 1, price);
  await preparePaymentAttempt(transaction, invoice.id, 'test');
  return { subscription, invoice };
}

export async function openRenewalInvoice(
  transaction: AccountTransaction,
  account: BillingAccount,
  renewalOn: string,
  now = new Date(),
) {
  const { subscription } = account;
  const existing = await findInvoice(transaction, subscription.id, renewalOn);
  if (existing && existing.status !== 'pending') return existing;
  if (subscription.status !== 'active' || subscription.cancelAt) throw subscriptionNotPayable();
  const term = await readTerm(transaction, subscription.id);
  if (!term || calendarDate(term.endsAt) !== renewalOn) {
    throw new ConflictException({
      code: 'RENEWAL_DATE_CHANGED',
      message: 'Refresh the subscription to get the next renewal date',
    });
  }
  const periods = existing?.periods ?? 1;
  const { price, planChangeId } = await priceRenewal(
    transaction,
    account,
    term.endsAt,
    periods,
    now,
    true,
  );
  return saveInvoice(transaction, subscription.id, renewalOn, periods, price, existing, {
    kind: 'renewal',
    planChangeId,
  });
}

export async function priceRenewal(
  transaction: AccountTransaction,
  account: BillingAccount,
  termEndsAt: Date,
  periods: number,
  now: Date,
  recordBlocked: boolean,
) {
  const { subscription } = account;
  const [scheduled] = await transaction
    .select()
    .from(subscriptionChanges)
    .where(
      and(
        eq(subscriptionChanges.subscriptionId, subscription.id),
        eq(subscriptionChanges.state, 'scheduled'),
        eq(subscriptionChanges.termEndsAt, termEndsAt),
      ),
    );
  if (scheduled) {
    if (termEndsAt > now) {
      throw new ConflictException({
        code: 'PLAN_CHANGE_RENEWAL_NOT_DUE',
        message: 'The scheduled plan change can be paid from the renewal date',
      });
    }
    const code = await subscriptionChangeBlock(transaction, subscription, scheduled, now);
    if (!code) {
      return {
        price: invoicePricing(scheduled.selection, subscription.billingPeriod, periods),
        planChangeId: scheduled.id,
      };
    }
    if (recordBlocked) {
      await transaction
        .update(subscriptionChanges)
        .set({ state: 'blocked', blockedReason: code })
        .where(eq(subscriptionChanges.id, scheduled.id));
    }
  }
  return { price: await priceInvoice(transaction, account, periods), planChangeId: undefined };
}

export async function requireInvoicePlanChange(
  transaction: AccountTransaction,
  subscription: Subscription,
  invoice: Invoice,
  now: Date,
) {
  if (!invoice.planChangeId) return;
  const [change] = await transaction
    .select()
    .from(subscriptionChanges)
    .where(
      and(
        eq(subscriptionChanges.id, invoice.planChangeId),
        eq(subscriptionChanges.subscriptionId, subscription.id),
      ),
    );
  const term = await readTerm(transaction, subscription.id);
  if (!change || !term || term.endsAt.getTime() !== change.termEndsAt.getTime())
    throw planChangeBlocked('PLAN_CHANGE_STALE');
  const valid =
    invoice.kind === 'plan_change'
      ? change.state === 'awaiting_payment' &&
        change.expiresAt > now &&
        change.termEndsAt > now &&
        change.proration?.amountCents === invoice.totalCents
      : invoice.kind === 'renewal' &&
        change.state === 'scheduled' &&
        change.termEndsAt <= now &&
        calendarDate(change.termEndsAt) === invoice.renewalOn;
  if (!valid) throw planChangeBlocked('PLAN_CHANGE_STALE');
  const code = await subscriptionChangeBlock(transaction, subscription, change, now);
  if (code) throw planChangeBlocked(code);
  return change;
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
