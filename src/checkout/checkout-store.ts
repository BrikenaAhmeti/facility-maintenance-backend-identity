import { InternalServerErrorException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import {
  invoiceLines,
  invoices,
  paymentAttempts,
  receipts,
  subscriptions,
} from '../database/checkout-schema';
import type { RegistrationRequest, RegistrationSite } from '../database/identity-schema';
import type { Quote } from '../database/quote-schema';
import { siteAddressKey } from '../site-address';

export const initialInvoice = 1;

type Line = Pick<
  typeof invoiceLines.$inferInsert,
  'siteRef' | 'code' | 'quantity' | 'unitPriceCents'
>;

export function checkoutLines(quote: Quote, sites: RegistrationSite[], annual: boolean) {
  const refs = new Map(sites.map((site) => [siteAddressKey(site), site.ref]));
  const months = annual ? 10 : 1;
  const lines: Line[] = [
    { code: 'plan_base', quantity: 1, unitPriceCents: quote.snapshot.basePriceCents },
  ];
  for (const site of quote.snapshot.sites) {
    const siteRef = refs.get(siteAddressKey(site));
    if (!siteRef) throw new InternalServerErrorException('The accepted quote has no matching site');
    lines.push(
      { siteRef, code: 'site_plan', quantity: 1, unitPriceCents: site.planPriceCents },
      { siteRef, code: 'site_scope', quantity: 1, unitPriceCents: site.siteSurchargeCents },
      ...site.extras.map((extra) => ({ siteRef, ...extra })),
    );
  }

  return lines.map(({ unitPriceCents, ...line }, index) => ({
    ...line,
    position: index + 1,
    unitPriceCents: unitPriceCents * months,
  }));
}

export async function findCheckoutInvoice(
  transaction: AccountTransaction,
  registrationId: string,
  lock = false,
) {
  const query = transaction
    .select({
      id: invoices.id,
      subscriptionId: subscriptions.id,
      status: invoices.status,
      currency: invoices.currency,
      totalCents: invoices.totalCents,
      billingPeriod: subscriptions.billingPeriod,
    })
    .from(subscriptions)
    .innerJoin(
      invoices,
      and(eq(invoices.subscriptionId, subscriptions.id), eq(invoices.sequence, initialInvoice)),
    )
    .where(eq(subscriptions.registrationRequestId, registrationId));
  const matches = await (lock ? query.for('update', { of: invoices }) : query);
  return matches.at(0);
}

export async function latestPaymentAttempt(transaction: AccountTransaction, invoiceId: string) {
  const attempts = await transaction
    .select({
      id: paymentAttempts.id,
      status: paymentAttempts.status,
      attemptNumber: paymentAttempts.attemptNumber,
    })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.invoiceId, invoiceId))
    .orderBy(desc(paymentAttempts.attemptNumber))
    .limit(1);
  return attempts.at(0);
}

export async function checkoutStatus(
  transaction: AccountTransaction,
  request: RegistrationRequest,
  invoice: Awaited<ReturnType<typeof findCheckoutInvoice>>,
) {
  const { id: registrationRequestId, status } = request;
  if (!invoice) return { registrationRequestId, status, invoice: null };

  const lines = await transaction
    .select({
      position: invoiceLines.position,
      siteRef: invoiceLines.siteRef,
      code: invoiceLines.code,
      quantity: invoiceLines.quantity,
      unitPriceCents: invoiceLines.unitPriceCents,
    })
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, invoice.id))
    .orderBy(invoiceLines.position);
  const attempt = await latestPaymentAttempt(transaction, invoice.id);
  const [receipt] = await transaction
    .select({ id: receipts.id, issuedAt: receipts.issuedAt })
    .from(receipts)
    .where(eq(receipts.invoiceId, invoice.id));

  return {
    registrationRequestId,
    status,
    invoice: {
      ...invoice,
      lines,
      paymentAttempt: attempt ? { id: attempt.id, status: attempt.status } : null,
      receipt: receipt ?? null,
    },
  };
}
