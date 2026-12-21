import { Inject, Injectable } from '@nestjs/common';
import type { ClassConstructor } from 'class-transformer';
import { and, eq, lt, sql } from 'drizzle-orm';
import { layoutUsage, workOrderCharges, workOrderUsage } from '../database/billing-usage-schema';
import { invoices, subscriptions } from '../database/checkout-schema';
import { Database } from '../database/database';
import { eventService, InvalidEventError, type EventEnvelope } from '../shared/event';
import { EventConsumer } from '../shared/event-consumer';
import { eventSubscription, type EventSubscription } from '../shared/event-subscription';
import { RabbitMqClient } from '../shared/rabbitmq-client';
import { RedisClient } from '../shared/redis-client';
import {
  ApprovedWorkOrderChargesEvent,
  LayoutUsageEvent,
  WorkOrderUsageEvent,
} from './billing-event-dto';
import { lockBillingAccount, saveInvoice } from './billing-store';

function subscribe<T extends object>(
  producer: 'maintenance' | 'property',
  type: string,
  schema: ClassConstructor<T>,
  handle: (event: EventEnvelope<T>, occurredAt: Date) => Promise<void>,
) {
  return eventSubscription(type, 1, schema, (event) => {
    const occurredAt = new Date(event.occurredAt);
    if (event.producer !== producer || !Number.isFinite(occurredAt.getTime())) {
      throw new InvalidEventError(`Invalid producer or date for ${type}`);
    }
    return handle(event, occurredAt);
  });
}

@Injectable()
export class BillingConsumer extends EventConsumer {
  protected readonly subscriptions: readonly EventSubscription[];

  constructor(
    rabbitMq: RabbitMqClient,
    redis: RedisClient,
    @Inject(eventService) service: string,
    private readonly database: Database,
  ) {
    super(rabbitMq, redis, service);
    this.subscriptions = [
      subscribe(
        'maintenance',
        'WorkOrderChargesFinalized',
        ApprovedWorkOrderChargesEvent,
        ({ data }) => this.saveCharges(data),
      ),
      subscribe('maintenance', 'WorkOrderSiteUsageChanged', WorkOrderUsageEvent, ({ data }) =>
        this.saveWorkOrderUsage(data),
      ),
      subscribe(
        'property',
        'LayoutUsageSnapshot',
        LayoutUsageEvent,
        ({ eventId, data }, occurredAt) => this.saveLayoutUsage(data, eventId, occurredAt),
      ),
    ];
  }

  private async saveCharges(data: ApprovedWorkOrderChargesEvent) {
    const {
      workOrderId,
      estimateRevision,
      approvedBy,
      clientId,
      siteRef,
      subscriptionId,
      currency,
      totalCents,
      partsCents,
      laborCents,
      additionalVisitCents,
    } = data;
    const confirmedAt = new Date(data.confirmedAt);
    if (
      !Number.isFinite(confirmedAt.getTime()) ||
      data.excessMinutes !== Math.max(0, data.minutes - data.includedMinutes) ||
      (laborCents > 0 && !data.excessMinutes) ||
      data.parts.reduce(
        (sum, part) => sum + BigInt(part.quantity) * BigInt(part.unitPriceCents),
        0n,
      ) !== BigInt(partsCents) ||
      partsCents + laborCents + additionalVisitCents !== totalCents
    )
      throw new InvalidEventError('Invalid approved work order charges');

    await this.database.client.transaction(async (transaction) => {
      const key = 'identity:work-order-charge:' + workOrderId;
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [previous] = await transaction
        .select({
          estimateRevision: workOrderCharges.estimateRevision,
          approvedBy: workOrderCharges.approvedBy,
          subscriptionId: invoices.subscriptionId,
          totalCents: invoices.totalCents,
        })
        .from(workOrderCharges)
        .innerJoin(invoices, eq(invoices.id, workOrderCharges.invoiceId))
        .where(eq(workOrderCharges.workOrderId, workOrderId));
      if (previous) {
        if (
          previous.estimateRevision !== estimateRevision ||
          previous.approvedBy !== approvedBy ||
          previous.subscriptionId !== subscriptionId ||
          previous.totalCents !== totalCents
        )
          throw new InvalidEventError('Conflicting charges for a finalized work order');
        return;
      }

      const [target] = await transaction
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(
          and(eq(subscriptions.id, subscriptionId), eq(subscriptions.organizationId, clientId)),
        );
      if (!target)
        throw new InvalidEventError('Work order charges do not match a client subscription');
      const account = await lockBillingAccount(transaction, subscriptionId, clientId);
      if (account.request.status !== 'approved')
        throw new InvalidEventError('Work order charges require an approved subscription');

      const components = [
        { code: 'work_order_parts', unitPriceCents: partsCents },
        { code: 'work_order_labor', unitPriceCents: laborCents },
        { code: 'work_order_visit', unitPriceCents: additionalVisitCents },
      ] as const;
      const lines = components
        .filter(({ unitPriceCents }) => unitPriceCents > 0)
        .map((line, index) => ({ ...line, siteRef, quantity: 1, position: index + 1 }));
      const invoice = await saveInvoice(
        transaction,
        subscriptionId,
        null,
        1,
        { currency, totalCents, lines },
        undefined,
        { kind: 'work_order' },
      );
      await transaction.insert(workOrderCharges).values({
        workOrderId,
        estimateRevision,
        approvedBy,
        invoiceId: invoice.id,
        confirmedAt,
      });
    });
  }

  private async saveWorkOrderUsage(snapshot: WorkOrderUsageEvent) {
    const {
      clientId,
      siteRef,
      revision,
      reservedVisits,
      consumedVisits,
      reservedIncludedVisits,
      consumedIncludedVisits,
    } = snapshot;
    if (reservedIncludedVisits > reservedVisits || consumedIncludedVisits > consumedVisits)
      throw new InvalidEventError('Invalid work order usage totals');
    await this.database.client
      .insert(workOrderUsage)
      .values({ clientId, siteRef, revision, snapshot })
      .onConflictDoUpdate({
        target: [workOrderUsage.clientId, workOrderUsage.siteRef],
        set: { revision, snapshot },
        setWhere: lt(workOrderUsage.revision, revision),
      });
  }

  private async saveLayoutUsage(snapshot: LayoutUsageEvent, eventId: string, occurredAt: Date) {
    await this.database.client
      .insert(layoutUsage)
      .values({ clientId: snapshot.clientId, snapshot, occurredAt, eventId })
      .onConflictDoUpdate({
        target: layoutUsage.clientId,
        set: { snapshot, occurredAt, eventId },
        setWhere: sql`(${layoutUsage.occurredAt}, ${layoutUsage.eventId})
          < (${occurredAt.toISOString()}::timestamptz, ${eventId})`,
      });
  }
}
