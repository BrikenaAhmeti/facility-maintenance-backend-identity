import { UnauthorizedException } from '@nestjs/common';
import { Command, CommandBus, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { hashToken } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import { AuthRateLimit } from '../auth/auth-rate-limit';
import { checkoutInvoice, checkoutStatus, preparePaymentAttempt } from '../checkout/checkout-store';
import { simulateInvoicePayment } from '../checkout/payment-settlement';
import { TestPaymentAdapter, type PaymentOutcome } from '../checkout/test-payment-adapter';
import { renewalRecoveryLinks, subscriptions } from '../database/checkout-schema';
import { Database } from '../database/database';
import { identityEvents, users } from '../database/identity-schema';
import { calendarDate } from './billing-calendar';
import {
  canSettle,
  findInvoice,
  lockBillingAccount,
  openRenewalInvoice,
  readTerm,
  subscriptionNotPayable,
} from './billing-store';

const linkLifetimeMs = 15 * 60_000;

export class RequestRenewalRecoveryCommand extends Command<void> {
  constructor(
    readonly email: string,
    readonly ip: string,
  ) {
    super();
  }
}

@CommandHandler(RequestRenewalRecoveryCommand)
export class RequestRenewalRecoveryHandler implements ICommandHandler<RequestRenewalRecoveryCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
    private readonly rateLimit: AuthRateLimit,
  ) {}

  async execute({ email, ip }: RequestRenewalRecoveryCommand) {
    if (!(await this.rateLimit.allowRenewalRecoveryRequest(email, ip))) return;
    await this.database.client.transaction(async (transaction) => {
      const [candidate] = await transaction
        .select({ subscriptionId: subscriptions.id, ownerId: users.id })
        .from(subscriptions)
        .innerJoin(users, eq(users.id, subscriptions.ownerId))
        .where(
          and(
            sql`lower(${users.email}) = ${email}`,
            eq(users.organizationId, subscriptions.organizationId),
            eq(users.role, 'client_admin'),
            ne(users.status, 'deactivated'),
            eq(subscriptions.status, 'active'),
            isNull(subscriptions.cancelAt),
          ),
        )
        .orderBy(desc(subscriptions.createdAt))
        .limit(1);
      if (!candidate) return;

      const { subscription, request } = await lockBillingAccount(
        transaction,
        candidate.subscriptionId,
      );
      if (
        subscription.ownerId !== candidate.ownerId ||
        subscription.cancelAt ||
        !subscription.organizationId ||
        subscription.status !== 'active'
      )
        return;
      const [owner] = await transaction
        .select()
        .from(users)
        .where(
          and(
            eq(users.id, candidate.ownerId),
            eq(users.organizationId, subscription.organizationId),
            eq(users.role, 'client_admin'),
            ne(users.status, 'deactivated'),
          ),
        );
      if (!owner || owner.email.toLowerCase() !== email) return;
      const now = new Date();
      const term = await readTerm(transaction, subscription.id);
      if (!term || term.endsAt > now) return;

      const renewalOn = calendarDate(term.endsAt);
      const [open] = await transaction
        .select({ id: renewalRecoveryLinks.id })
        .from(renewalRecoveryLinks)
        .where(
          and(
            eq(renewalRecoveryLinks.subscriptionId, subscription.id),
            eq(renewalRecoveryLinks.renewalOn, renewalOn),
            gt(renewalRecoveryLinks.expiresAt, now),
          ),
        );
      if (open) return;

      const id = randomUUID();
      const expiresAt = new Date(now.getTime() + linkLifetimeMs);
      const tokenHash = hashToken(this.keys.renewalRecoveryToken(id));
      const link = { id, ownerId: owner.id, renewalOn, tokenHash, expiresAt };
      await transaction
        .insert(renewalRecoveryLinks)
        .values({ subscriptionId: subscription.id, ...link })
        .onConflictDoUpdate({ target: renewalRecoveryLinks.subscriptionId, set: link });
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: 'SubscriptionRecoveryRequested',
          data: {
            email: owner.email,
            language: owner.language,
            orgId: subscription.organizationId,
            subscriptionId: subscription.id,
            registrationRequestId: request.id,
            linkId: id,
            expiresAt: expiresAt.toISOString(),
          },
        },
      });
    });
  }
}

export function invalidRecoveryLink() {
  return new UnauthorizedException({
    code: 'RENEWAL_RECOVERY_INVALID',
    message: 'A current owner verification link is required',
  });
}

type RecoveryCheckout = {
  subscriptionId: string;
  renewalOn: string;
  invoice: Awaited<ReturnType<typeof checkoutStatus>>['invoice'];
};

export class RenewalRecoveryCheckoutCommand extends Command<RecoveryCheckout> {
  constructor(
    readonly subscriptionId: string,
    readonly token: string,
    readonly start: boolean,
    readonly testOutcome?: PaymentOutcome,
  ) {
    super();
  }
}

@CommandHandler(RenewalRecoveryCheckoutCommand)
export class RenewalRecoveryCheckoutHandler implements ICommandHandler<RenewalRecoveryCheckoutCommand> {
  constructor(
    private readonly database: Database,
    private readonly commands: CommandBus,
    private readonly adapter: TestPaymentAdapter,
  ) {}

  async execute({ subscriptionId, token, start, testOutcome }: RenewalRecoveryCheckoutCommand) {
    if (testOutcome) this.adapter.requireAvailable();
    const recovery = await this.database.client.transaction(async (transaction) => {
      const filter = and(
        eq(renewalRecoveryLinks.subscriptionId, subscriptionId),
        eq(renewalRecoveryLinks.tokenHash, hashToken(token)),
        gt(renewalRecoveryLinks.expiresAt, new Date()),
      );
      const [candidate] = await transaction
        .select({ id: renewalRecoveryLinks.id })
        .from(renewalRecoveryLinks)
        .where(filter);
      if (!candidate) throw invalidRecoveryLink();
      const account = await lockBillingAccount(transaction, subscriptionId);
      const { subscription, request } = account;
      if (!subscription.ownerId || !subscription.organizationId) throw invalidRecoveryLink();
      const [link] = await transaction
        .select({ renewalOn: renewalRecoveryLinks.renewalOn })
        .from(renewalRecoveryLinks)
        .innerJoin(users, eq(users.id, renewalRecoveryLinks.ownerId))
        .where(
          and(
            filter,
            gt(renewalRecoveryLinks.expiresAt, new Date()),
            eq(users.id, subscription.ownerId),
            eq(users.organizationId, subscription.organizationId),
            eq(users.role, 'client_admin'),
            ne(users.status, 'deactivated'),
          ),
        );
      if (!link) throw invalidRecoveryLink();

      const invoice = start
        ? await openRenewalInvoice(transaction, account, link.renewalOn)
        : await findInvoice(transaction, subscriptionId, link.renewalOn);
      if (start && invoice && invoice.status !== 'paid') {
        if (!canSettle(account, invoice)) throw subscriptionNotPayable();
        await preparePaymentAttempt(transaction, invoice.id, 'test');
      }
      const checkout = await checkoutStatus(
        transaction,
        request,
        invoice && checkoutInvoice(invoice, subscription.billingPeriod),
      );
      return { subscriptionId, renewalOn: link.renewalOn, invoice: checkout.invoice };
    });
    const settled = await simulateInvoicePayment(
      this.commands,
      this.adapter,
      recovery.invoice,
      testOutcome,
    );
    return settled ? { ...recovery, invoice: settled.checkout.invoice } : recovery;
  }
}
