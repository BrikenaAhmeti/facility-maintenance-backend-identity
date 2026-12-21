import { and, desc, eq } from 'drizzle-orm';
import type { AccountTransaction } from '../auth/account-store';
import {
  subscriptionChanges,
  type Subscription,
  type SubscriptionSelection,
} from '../database/checkout-schema';
import { registrationRequests } from '../database/identity-schema';
import { readRegistrationQuote } from '../registration/registration-quote';

export async function readSubscriptionSelection(
  transaction: AccountTransaction,
  subscription: Subscription,
): Promise<(SubscriptionSelection & { changeId: string | null }) | undefined> {
  const [applied] = await transaction
    .select({ id: subscriptionChanges.id, selection: subscriptionChanges.selection })
    .from(subscriptionChanges)
    .where(
      and(
        eq(subscriptionChanges.subscriptionId, subscription.id),
        eq(subscriptionChanges.state, 'applied'),
      ),
    )
    .orderBy(desc(subscriptionChanges.appliedAt), desc(subscriptionChanges.id))
    .limit(1);
  if (applied) return { ...applied.selection, changeId: applied.id };

  const accepted = await readRegistrationQuote(transaction, subscription.registrationRequestId);
  const [request] = await transaction
    .select({ sites: registrationRequests.sites })
    .from(registrationRequests)
    .where(eq(registrationRequests.id, subscription.registrationRequestId));
  if (!accepted || !request?.sites?.length) return;
  const { snapshot, monthlyTotalCents, annualTotalCents } = accepted.quote;
  return {
    pricing: { snapshot, monthlyTotalCents, annualTotalCents },
    sites: request.sites,
    changeId: null,
  };
}
