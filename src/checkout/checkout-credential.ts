import { UnauthorizedException } from '@nestjs/common';
import { and, eq, gt } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { hashToken, type AccountTransaction } from '../auth/account-store';
import { checkoutCredentials } from '../database/checkout-schema';

const checkoutLifetimeMs = 10 * 60_000;

export async function issueCheckoutCredential(
  transaction: AccountTransaction,
  id: string,
  now: Date,
) {
  const checkoutCredential = randomBytes(32).toString('base64url');
  const checkoutExpiresAt = new Date(now.getTime() + checkoutLifetimeMs);
  const values = {
    tokenHash: hashToken(checkoutCredential),
    createdAt: now,
    expiresAt: checkoutExpiresAt,
  };
  await transaction
    .insert(checkoutCredentials)
    .values({ registrationRequestId: id, ...values })
    .onConflictDoUpdate({ target: checkoutCredentials.registrationRequestId, set: values });
  return { id, status: 'awaiting_payment' as const, checkoutCredential, checkoutExpiresAt };
}

export async function hasActiveCheckoutCredential(
  transaction: AccountTransaction,
  id: string,
  now: Date,
) {
  const [credential] = await transaction
    .select({ id: checkoutCredentials.registrationRequestId })
    .from(checkoutCredentials)
    .where(
      and(
        eq(checkoutCredentials.registrationRequestId, id),
        gt(checkoutCredentials.expiresAt, now),
      ),
    );
  return Boolean(credential);
}

export function invalidCheckoutCredential() {
  return new UnauthorizedException({
    code: 'CHECKOUT_CREDENTIAL_INVALID',
    message: 'A valid checkout credential is required',
  });
}

export function readCheckoutCredential(authorization?: string) {
  const credential = /^Bearer +([\w-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!credential) throw invalidCheckoutCredential();
  return credential;
}

export async function requireCheckoutCredential(
  transaction: AccountTransaction,
  id: string,
  credential: string,
) {
  const [match] = await transaction
    .select({ expiresAt: checkoutCredentials.expiresAt })
    .from(checkoutCredentials)
    .where(
      and(
        eq(checkoutCredentials.registrationRequestId, id),
        eq(checkoutCredentials.tokenHash, hashToken(credential)),
      ),
    );
  if (!match) throw invalidCheckoutCredential();
  if (match.expiresAt <= new Date()) {
    throw new UnauthorizedException({
      code: 'CHECKOUT_CREDENTIAL_EXPIRED',
      message: 'Verify your email again to continue checkout',
    });
  }
}
