import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { emailInUse, type AccountTransaction } from '../auth/account-store';
import { AuthKeys } from '../auth/auth-keys';
import {
  hasActiveCheckoutCredential,
  issueCheckoutCredential,
} from '../checkout/checkout-credential';
import { registrationQuotes } from '../database/checkout-schema';
import { Database } from '../database/database';
import {
  emailVerifications,
  identityEvents,
  registrationRequests,
  users,
  type RegistrationRequest,
} from '../database/identity-schema';
import { siteAddressKey } from '../site-address';
import type { SubmitRegistrationDto } from './registration-dto';
import { acceptQuote, supportsCheckout } from './registration-quote';

const verificationLifetimeMs = 15 * 60_000;
const resendDelayMs = 60_000;
const attemptLimit = 5;

type VerificationReceipt = {
  id: string;
  status: 'pending_verification' | 'awaiting_payment';
  expiresAt: Date;
};

function registrationSites(sites: SubmitRegistrationDto['sites']): RegistrationRequest['sites'] {
  if (!sites) return null;

  const addresses = new Set<string>();
  return sites.map(({ name, city, address, scope }) => {
    const key = siteAddressKey({ city, address });
    if (addresses.has(key)) {
      throw new BadRequestException({
        code: 'REGISTRATION_DUPLICATE_ADDRESS',
        message: 'Each site must have a different address',
      });
    }
    addresses.add(key);
    return { ref: randomUUID(), name, city, address, scope };
  });
}

export async function lockRegistration(
  transaction: AccountTransaction,
  id: string,
): Promise<RegistrationRequest | undefined> {
  const [request] = await transaction
    .select()
    .from(registrationRequests)
    .where(eq(registrationRequests.id, id))
    .for('update');
  return request;
}

async function latestVerification(
  transaction: AccountTransaction,
  id: string,
): Promise<typeof emailVerifications.$inferSelect | undefined> {
  const [verification] = await transaction
    .select()
    .from(emailVerifications)
    .where(eq(emailVerifications.registrationRequestId, id))
    .orderBy(desc(emailVerifications.createdAt), desc(emailVerifications.id))
    .limit(1);
  return verification;
}

async function issueVerification(
  transaction: AccountTransaction,
  keys: AuthKeys,
  request: RegistrationRequest,
  now: Date,
  previousCode?: string,
): Promise<VerificationReceipt> {
  let verificationId: string;
  let code: string;
  do {
    verificationId = randomUUID();
    code = keys.verificationCode(verificationId);
  } while (code === previousCode);

  const expiresAt = new Date(now.getTime() + verificationLifetimeMs);
  await transaction.insert(emailVerifications).values({
    id: verificationId,
    registrationRequestId: request.id,
    tokenHash: keys.hashVerificationCode(verificationId, code),
    createdAt: now,
    expiresAt,
  });
  await transaction.insert(identityEvents).values({
    occurredAt: now,
    event: {
      type: 'EmailVerificationRequested',
      data: {
        registrationRequestId: request.id,
        verificationId,
        email: request.email,
        language: request.language,
        expiresAt: expiresAt.toISOString(),
      },
    },
  });
  return {
    id: request.id,
    status: request.status === 'awaiting_payment' ? request.status : 'pending_verification',
    expiresAt,
  };
}

export class SubmitRegistrationCommand extends Command<VerificationReceipt> {
  constructor(
    readonly input: SubmitRegistrationDto,
    readonly language: RegistrationRequest['language'],
  ) {
    super();
  }
}

@CommandHandler(SubmitRegistrationCommand)
export class SubmitRegistrationHandler implements ICommandHandler<SubmitRegistrationCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ input, language }: SubmitRegistrationCommand) {
    const sites = registrationSites(input.sites);
    if (!input.quoteId && input.billingPeriod) {
      throw new BadRequestException({
        code: 'QUOTE_REQUIRED',
        message: 'A quote is required to choose a billing period',
      });
    }
    return this.database.client.transaction(async (transaction) => {
      const { email, fullName, organizationType } = input;
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${email}, 0))`);

      const existingUser = await transaction.query.users.findFirst({
        columns: { id: true },
        where: sql`lower(${users.email}) = ${email}`,
      });
      if (existingUser) throw emailInUse();

      const existingRequest = await transaction.query.registrationRequests.findFirst({
        columns: { id: true },
        where: and(
          sql`lower(${registrationRequests.email}) = ${email}`,
          inArray(registrationRequests.status, [
            'pending_verification',
            'pending',
            'awaiting_payment',
          ]),
        ),
      });
      if (existingRequest) throw emailInUse();

      const building = organizationType === 'building';
      const now = new Date();
      const quote = input.quoteId
        ? await acceptQuote(transaction, input.quoteId, email, sites, now)
        : undefined;
      const [request] = await transaction
        .insert(registrationRequests)
        .values({
          email,
          fullName,
          organizationType,
          sites,
          organizationName: (building ? input.buildingName : input.organizationName) ?? fullName,
          businessNumber: organizationType === 'business' ? input.businessNumber : null,
          buildingName: building ? input.buildingName : null,
          unitCount: building ? input.unitCount : null,
          phone: input.phone,
          maintenanceMode: input.maintenanceMode ?? quote?.snapshot.maintenanceMode ?? 'managed',
          language,
          status: 'pending_verification',
          createdAt: now,
        })
        .returning();
      if (quote) {
        const [accepted] = await transaction
          .insert(registrationQuotes)
          .values({
            registrationRequestId: request.id,
            quoteId: quote.id,
            billingPeriod: input.billingPeriod ?? 'monthly',
          })
          .onConflictDoNothing({ target: registrationQuotes.quoteId })
          .returning({ quoteId: registrationQuotes.quoteId });
        if (!accepted) {
          throw new ConflictException({
            code: 'QUOTE_ALREADY_USED',
            message: 'This quote is already linked to a registration',
          });
        }
      }
      return issueVerification(transaction, this.keys, request, now);
    });
  }
}

type VerifiedRegistration =
  { id: string; status: 'pending' } | Awaited<ReturnType<typeof issueCheckoutCredential>>;

export class VerifyRegistrationCommand extends Command<VerifiedRegistration> {
  constructor(
    readonly id: string,
    readonly code: string,
  ) {
    super();
  }
}

@CommandHandler(VerifyRegistrationCommand)
export class VerifyRegistrationHandler implements ICommandHandler<VerifyRegistrationCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  async execute({ id, code }: VerifyRegistrationCommand) {
    const verified = await this.database.client.transaction(async (transaction) => {
      const request = await lockRegistration(transaction, id);
      const renewing = request?.status === 'awaiting_payment';
      if (!request || (request.status !== 'pending_verification' && !renewing)) return;
      const verification = await latestVerification(transaction, id);
      if (!verification || verification.usedAt) return;

      const now = new Date();
      if (renewing && (await hasActiveCheckoutCredential(transaction, id, now))) return;
      if (verification.expiresAt <= now) {
        throw new BadRequestException({
          code: 'VERIFICATION_CODE_EXPIRED',
          message: 'Verification code has expired',
        });
      }
      if (verification.attempts >= attemptLimit) return;

      const received = Buffer.from(this.keys.hashVerificationCode(verification.id, code));
      const expected = Buffer.from(verification.tokenHash);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        await transaction
          .update(emailVerifications)
          .set({ attempts: verification.attempts + 1 })
          .where(eq(emailVerifications.id, verification.id));
        return;
      }

      await transaction
        .update(emailVerifications)
        .set({ usedAt: now })
        .where(eq(emailVerifications.id, verification.id));
      if (renewing) return issueCheckoutCredential(transaction, id, now);

      const payable = await supportsCheckout(transaction, request);
      await transaction
        .update(registrationRequests)
        .set({ status: payable ? 'awaiting_payment' : 'pending' })
        .where(eq(registrationRequests.id, id));
      await transaction.insert(identityEvents).values({
        occurredAt: now,
        event: {
          type: 'RegistrationSubmitted',
          data: {
            registrationRequestId: id,
            organizationType: request.organizationType,
            email: request.email,
            language: request.language,
          },
        },
      });
      if (payable) return issueCheckoutCredential(transaction, id, now);
      return { id, status: 'pending' as const };
    });

    if (!verified) {
      throw new BadRequestException({
        code: 'VERIFICATION_CODE_INVALID',
        message: 'Verification code is invalid',
      });
    }
    return verified;
  }
}

export class ResendVerificationCommand extends Command<VerificationReceipt> {
  constructor(readonly id: string) {
    super();
  }
}

@CommandHandler(ResendVerificationCommand)
export class ResendVerificationHandler implements ICommandHandler<ResendVerificationCommand> {
  constructor(
    private readonly database: Database,
    private readonly keys: AuthKeys,
  ) {}

  execute({ id }: ResendVerificationCommand) {
    return this.database.client.transaction(async (transaction) => {
      const request = await lockRegistration(transaction, id);
      if (!request) throw new NotFoundException('Registration request not found');
      const renewing = request.status === 'awaiting_payment';
      if (request.status !== 'pending_verification' && !renewing) {
        throw new ConflictException({
          code: 'REGISTRATION_NOT_PENDING_VERIFICATION',
          message: 'Registration is not awaiting verification',
        });
      }

      const verification = await latestVerification(transaction, id);
      const now = new Date();
      if (renewing && (await hasActiveCheckoutCredential(transaction, id, now))) {
        throw new ConflictException({
          code: 'CHECKOUT_CREDENTIAL_ACTIVE',
          message: 'The checkout credential has not expired',
        });
      }
      if (verification) {
        const retryAfter = Math.ceil(
          (verification.createdAt.getTime() + resendDelayMs - now.getTime()) / 1_000,
        );
        if (retryAfter > 0) {
          throw new HttpException(
            {
              code: 'VERIFICATION_RESEND_RATE_LIMITED',
              message: 'Please wait before requesting another verification code',
              retryAfter,
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        await transaction
          .update(emailVerifications)
          .set({ usedAt: now })
          .where(
            and(
              eq(emailVerifications.registrationRequestId, id),
              isNull(emailVerifications.usedAt),
            ),
          );
      }
      const previousCode = verification && this.keys.verificationCode(verification.id);
      return issueVerification(transaction, this.keys, request, now, previousCode);
    });
  }
}
