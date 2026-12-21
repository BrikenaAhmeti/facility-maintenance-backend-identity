import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, desc, eq, inArray, isNull, lte, notExists, or, sql } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import type { AccountTransaction } from '../auth/account-store';
import { queueClientSnapshots, queueMemberAccess } from '../clients/client-snapshots';
import { queueClientState } from '../clients/client-store';
import {
  invoices,
  renewalReminders,
  subscriptions,
  subscriptionTerms,
} from '../database/checkout-schema';
import { Database } from '../database/database';
import { identityEvents, organizations, refreshTokens, users } from '../database/identity-schema';
import {
  calendarDate,
  renewalDeadlines,
  renewalGraceDays,
  renewalWarningDays,
  shiftBillingDays,
} from './billing-calendar';
import { lockBillingAccount, openRenewalInvoice, readTerm } from './billing-store';
import { markRenewalReminder, renewalNotice } from './renewal-notices';

@Injectable()
export class RenewalSchedule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RenewalSchedule.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<number | void>;

  constructor(private readonly database: Database) {}

  onApplicationBootstrap() {
    const tick = () => {
      this.running ??= this.run()
        .catch(() => this.logger.error('Could not check overdue renewals'))
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(tick, 60_000).unref();
    tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  run(now = new Date()) {
    return this.database.client.transaction(async (transaction) => {
      const { rows } = await transaction.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended('identity:renewal-schedule', 0)) as locked`,
      );
      if (!rows[0]?.locked) return 0;
      const latest = transaction
        .selectDistinctOn([invoices.subscriptionId], {
          subscriptionId: invoices.subscriptionId,
          dueAt: subscriptionTerms.endsAt,
        })
        .from(subscriptionTerms)
        .innerJoin(invoices, eq(invoices.id, subscriptionTerms.invoiceId))
        .orderBy(invoices.subscriptionId, desc(invoices.sequence))
        .as('latest_subscription_term');
      const missing = (kind: 'missed' | 'warning' | 'suspended') =>
        notExists(
          transaction
            .select({ kind: renewalReminders.kind })
            .from(renewalReminders)
            .where(
              and(
                eq(renewalReminders.subscriptionId, latest.subscriptionId),
                eq(renewalReminders.dueAt, latest.dueAt),
                eq(renewalReminders.kind, kind),
              ),
            ),
        );
      const candidates = await transaction
        .select({ id: subscriptions.id })
        .from(latest)
        .innerJoin(subscriptions, eq(subscriptions.id, latest.subscriptionId))
        .innerJoin(organizations, eq(organizations.id, subscriptions.organizationId))
        .where(
          and(
            eq(subscriptions.status, 'active'),
            isNull(subscriptions.cancelAt),
            isNull(organizations.billingSuspendedAt),
            lte(latest.dueAt, now),
            or(
              missing('missed'),
              and(
                lte(latest.dueAt, shiftBillingDays(now, -renewalWarningDays)),
                missing('warning'),
              ),
              and(
                lte(latest.dueAt, shiftBillingDays(now, -renewalGraceDays)),
                missing('suspended'),
              ),
            ),
          ),
        )
        .orderBy(latest.dueAt, subscriptions.id)
        .limit(25);

      for (const { id } of candidates) await this.checkSubscription(transaction, id, now);
      return candidates.length;
    });
  }

  private async checkSubscription(
    transaction: AccountTransaction,
    subscriptionId: string,
    now: Date,
  ) {
    const account = await lockBillingAccount(transaction, subscriptionId);
    const { organizationId, status, cancelAt } = account.subscription;
    if (!organizationId || status !== 'active' || cancelAt) return;
    const term = await readTerm(transaction, subscriptionId);
    if (!term || term.endsAt > now) return;

    const dueAt = term.endsAt;
    const invoice = await openRenewalInvoice(transaction, account, calendarDate(dueAt), now);
    if (invoice.status !== 'pending') return;
    const notice = await renewalNotice(transaction, account, invoice, dueAt);
    const { warningAt, graceEndsAt } = renewalDeadlines(dueAt);
    const key = { subscriptionId, dueAt };

    if (await markRenewalReminder(transaction, { ...key, kind: 'missed' }, now)) {
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: 'SubscriptionRenewalFailed',
          data: {
            ...notice,
            organizationId,
            paymentAttemptId: null,
            amountCents: invoice.totalCents,
            currency: 'EUR',
            reason: 'missed',
          },
        },
      });
    }
    if (
      now >= warningAt &&
      (await markRenewalReminder(transaction, { ...key, kind: 'warning' }, now))
    ) {
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: { type: 'SubscriptionRenewalWarning', data: notice },
      });
    }
    if (
      now < graceEndsAt ||
      !(await markRenewalReminder(transaction, { ...key, kind: 'suspended' }, now))
    ) {
      return;
    }
    const [client] = await transaction
      .update(organizations)
      .set({ billingSuspendedAt: now })
      .where(and(eq(organizations.id, organizationId), isNull(organizations.billingSuspendedAt)))
      .returning();
    if (!client) return;
    await transaction
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(
          isNull(refreshTokens.revokedAt),
          inArray(
            refreshTokens.userId,
            transaction
              .select({ id: users.id })
              .from(users)
              .where(eq(users.organizationId, organizationId)),
          ),
        ),
      );
    await transaction.insert(identityEvents).values({
      occurredAt: now,
      event: { type: 'SubscriptionAccessSuspended', data: notice },
    });
    await queueClientState(transaction, client);
    await queueMemberAccess(transaction, client, now);
    await queueClientSnapshots(transaction, organizationId, now);
    await queueAudit(
      transaction,
      {
        clientId: organizationId,
        action: 'client.billing_hold',
        target: { type: 'client', id: organizationId },
        changedFields: ['billingSuspendedAt'],
      },
      now,
    );
  }
}
