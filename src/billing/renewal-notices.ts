import { and, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import { renewalReminders, type Invoice } from '../database/checkout-schema';
import { users, type BillingNotice } from '../database/identity-schema';
import { renewalDeadlines } from './billing-calendar';
import { subscriptionNotPayable, type BillingAccount } from './billing-store';

type ReminderKey = Pick<typeof renewalReminders.$inferInsert, 'subscriptionId' | 'dueAt' | 'kind'>;

export async function markRenewalReminder(
  transaction: AccountTransaction,
  key: ReminderKey,
  now: Date,
) {
  const [reminder] = await transaction
    .insert(renewalReminders)
    .values({ ...key, recordedAt: now })
    .onConflictDoNothing()
    .returning({ kind: renewalReminders.kind });
  return Boolean(reminder);
}

export async function hasMissedReminder(
  transaction: AccountTransaction,
  subscriptionId: string,
  dueAt: Date,
) {
  const [reminder] = await transaction
    .select({ kind: renewalReminders.kind })
    .from(renewalReminders)
    .where(
      and(
        eq(renewalReminders.subscriptionId, subscriptionId),
        eq(renewalReminders.dueAt, dueAt),
        eq(renewalReminders.kind, 'missed'),
      ),
    );
  return Boolean(reminder);
}

export async function renewalNotice(
  transaction: AccountTransaction,
  { subscription, request }: BillingAccount,
  invoice: Invoice,
  dueAt: Date,
): Promise<BillingNotice> {
  const { organizationId, ownerId } = subscription;
  if (!organizationId) throw subscriptionNotPayable();
  const recipient = { email: users.email, language: users.language };
  const [payer] = ownerId
    ? await transaction
        .select(recipient)
        .from(users)
        .where(and(eq(users.id, ownerId), eq(users.organizationId, organizationId)))
    : [];
  const staff = await transaction
    .select(recipient)
    .from(users)
    .where(and(eq(users.role, 'platform_admin'), eq(users.status, 'active')))
    .orderBy(users.id);
  return {
    orgId: organizationId,
    subscriptionId: subscription.id,
    registrationRequestId: request.id,
    invoiceId: invoice.id,
    dueAt: dueAt.toISOString(),
    graceEndsAt: renewalDeadlines(dueAt).graceEndsAt.toISOString(),
    payer: payer ?? { email: request.email, language: request.language },
    staff,
  };
}
