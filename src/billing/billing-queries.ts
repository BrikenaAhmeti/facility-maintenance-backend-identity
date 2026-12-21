import { NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, count, desc, eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import { latestPaymentAttempt, readInvoiceLines } from '../checkout/checkout-store';
import { workOrderCharges } from '../database/billing-usage-schema';
import {
  cashCorrections,
  cashPayments,
  invoices,
  receipts,
  subscriptions,
  subscriptionTerms,
  type Invoice,
  type Subscription,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { registrationRequests } from '../database/identity-schema';
import { pageResult, type Page } from '../pagination';
import { requireUserAccess } from '../users/user-management-access';
import { billingRoles, requireBillingScope } from './billing-access';
import { paidThrough } from './billing-calendar';
import type { InvoiceFiltersDto } from './billing-dto';
import { billingSuspension, readTerm, subscriptionState } from './billing-store';
import { readSubscriptionSelection } from './subscription-selection';

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const historyColumns = {
  invoice: invoices,
  organizationId: subscriptions.organizationId,
  billingPeriod: subscriptions.billingPeriod,
  term: subscriptionTerms,
  receipt: { id: receipts.id, issuedAt: receipts.issuedAt },
};

type InvoiceHistoryEntry = Invoice & {
  organizationId: string | null;
  billingPeriod: Subscription['billingPeriod'];
  term: typeof subscriptionTerms.$inferSelect | null;
  receipt: Pick<typeof receipts.$inferSelect, 'id' | 'issuedAt'> | null;
  paidThrough: string | null;
};

export class ListInvoicesQuery extends Query<Page<InvoiceHistoryEntry>> {
  constructor(
    readonly actorId: string,
    readonly filters: InvoiceFiltersDto,
  ) {
    super();
  }
}

@QueryHandler(ListInvoicesQuery)
export class ListInvoicesHandler implements IQueryHandler<ListInvoicesQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, filters }: ListInvoicesQuery) {
    return this.database.client.transaction(async (transaction) => {
      const { actor } = await requireUserAccess(transaction, actorId, billingRoles, false);
      if (filters.organizationId) requireBillingScope(actor, filters.organizationId);
      const organizationId = filters.organizationId ?? actor.organizationId;
      const filter = and(
        organizationId ? eq(subscriptions.organizationId, organizationId) : undefined,
        filters.subscriptionId ? eq(invoices.subscriptionId, filters.subscriptionId) : undefined,
      );
      const [{ total }] = await transaction
        .select({ total: count() })
        .from(invoices)
        .innerJoin(subscriptions, eq(subscriptions.id, invoices.subscriptionId))
        .where(filter);
      const rows = await transaction
        .select(historyColumns)
        .from(invoices)
        .innerJoin(subscriptions, eq(subscriptions.id, invoices.subscriptionId))
        .leftJoin(subscriptionTerms, eq(subscriptionTerms.invoiceId, invoices.id))
        .leftJoin(receipts, eq(receipts.invoiceId, invoices.id))
        .where(filter)
        .orderBy(desc(invoices.createdAt), desc(invoices.id))
        .limit(filters.pageSize)
        .offset((filters.page - 1) * filters.pageSize);
      const data = rows.map(({ invoice, term, ...details }) => ({
        ...invoice,
        ...details,
        term,
        paidThrough: term ? paidThrough(term.endsAt) : null,
      }));
      return pageResult(data, total, filters);
    }, snapshot);
  }
}

async function readInvoiceDetails(transaction: AccountTransaction, actorId: string, id: string) {
  const { actor } = await requireUserAccess(transaction, actorId, billingRoles, false);
  const [record] = await transaction
    .select({
      ...historyColumns,
      clientName: registrationRequests.organizationName,
      workOrder: {
        id: workOrderCharges.workOrderId,
        estimateRevision: workOrderCharges.estimateRevision,
        confirmedAt: workOrderCharges.confirmedAt,
      },
    })
    .from(invoices)
    .innerJoin(subscriptions, eq(subscriptions.id, invoices.subscriptionId))
    .innerJoin(
      registrationRequests,
      eq(registrationRequests.id, subscriptions.registrationRequestId),
    )
    .leftJoin(subscriptionTerms, eq(subscriptionTerms.invoiceId, invoices.id))
    .leftJoin(receipts, eq(receipts.invoiceId, invoices.id))
    .leftJoin(workOrderCharges, eq(workOrderCharges.invoiceId, invoices.id))
    .where(eq(invoices.id, id));
  if (!record) throw new NotFoundException('Invoice not found');
  requireBillingScope(actor, record.organizationId);

  const lines = await readInvoiceLines(transaction, id);
  const attempt = await latestPaymentAttempt(transaction, id);
  const [cash] = await transaction
    .select()
    .from(cashPayments)
    .where(eq(cashPayments.invoiceId, id));
  const corrections = cash
    ? await transaction
        .select()
        .from(cashCorrections)
        .where(eq(cashCorrections.invoiceId, id))
        .orderBy(desc(cashCorrections.recordedAt), desc(cashCorrections.id))
    : [];
  const { invoice, term, ...details } = record;
  return {
    ...invoice,
    ...details,
    term,
    paidThrough: term ? paidThrough(term.endsAt) : null,
    lines,
    paymentAttempt: attempt ?? null,
    cash: cash ?? null,
    corrections,
  };
}

export type InvoiceDetails = Awaited<ReturnType<typeof readInvoiceDetails>>;

export class GetInvoiceQuery extends Query<InvoiceDetails> {
  constructor(
    readonly actorId: string,
    readonly invoiceId: string,
    readonly forReceipt = false,
  ) {
    super();
  }
}

@QueryHandler(GetInvoiceQuery)
export class GetInvoiceHandler implements IQueryHandler<GetInvoiceQuery> {
  constructor(private readonly database: Database) {}

  async execute({ actorId, invoiceId, forReceipt }: GetInvoiceQuery) {
    const invoice = await this.database.client.transaction(
      (transaction) => readInvoiceDetails(transaction, actorId, invoiceId),
      snapshot,
    );
    if (forReceipt) {
      await queueAudit(this.database.client, {
        actor: actorId,
        clientId: invoice.organizationId,
        action: 'billing.read_receipt',
        target: { type: 'invoice', id: invoiceId },
      });
    }
    return invoice;
  }
}

type SubscriptionDetails = ReturnType<typeof subscriptionState> & {
  planVersionId: string;
  selection: NonNullable<Awaited<ReturnType<typeof readSubscriptionSelection>>> | null;
};

export class GetSubscriptionQuery extends Query<SubscriptionDetails> {
  constructor(
    readonly actorId: string,
    readonly subscriptionId: string,
  ) {
    super();
  }
}

@QueryHandler(GetSubscriptionQuery)
export class GetSubscriptionHandler implements IQueryHandler<GetSubscriptionQuery> {
  constructor(private readonly database: Database) {}

  execute({ actorId, subscriptionId }: GetSubscriptionQuery) {
    return this.database.client.transaction(async (transaction) => {
      const { actor } = await requireUserAccess(transaction, actorId, billingRoles, false);
      const [subscription] = await transaction
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId));
      if (!subscription) throw new NotFoundException('Subscription not found');
      requireBillingScope(actor, subscription.organizationId);
      const term = await readTerm(transaction, subscriptionId);
      const suspendedAt = await billingSuspension(transaction, subscription.organizationId);
      const selection = await readSubscriptionSelection(transaction, subscription);
      return {
        ...subscriptionState(subscription, term, suspendedAt),
        planVersionId: subscription.planVersionId,
        selection: selection ?? null,
      };
    }, snapshot);
  }
}
