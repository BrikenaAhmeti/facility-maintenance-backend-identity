import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { renewalRecoveryLinks } from '../database/checkout-schema';
import { Database } from '../database/database';
import {
  emailVerifications,
  identityEvents,
  invitations,
  passwordResets,
  type IdentityEvent,
} from '../database/identity-schema';
import type { NewEvent } from '../shared/event';
import { EventPublisher } from '../shared/event-publisher';
import { hashToken, type AccountTransaction } from './account-store';
import { AuthKeys } from './auth-keys';

@Injectable()
export class IdentityEvents implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(IdentityEvents.name);
  private timer?: NodeJS.Timeout;
  private publishing?: Promise<void>;

  constructor(
    private readonly database: Database,
    private readonly publisher: EventPublisher,
    private readonly keys: AuthKeys,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.publishing ??= this.publishBatch()
        .catch(() => this.logger.error('Could not publish pending identity events'))
        .finally(() => {
          this.publishing = undefined;
        });
    }, 1_000).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async publishBatch() {
    for (let index = 0; this.timer && index < 50; index += 1) {
      if (!(await this.publishNext())) break;
    }
  }

  private publishNext() {
    return this.database.client.transaction(async (transaction) => {
      const [pending] = await transaction
        .select()
        .from(identityEvents)
        .orderBy(identityEvents.sequence)
        .limit(1)
        .for('update');
      if (!pending) return false;

      const { event, sequence, eventId, occurredAt } = pending;
      const message = await this.publicEvent(transaction, event);
      if (message) {
        await this.publisher.publish({ ...message, eventId, occurredAt: occurredAt.toISOString() });
      }
      await transaction.delete(identityEvents).where(eq(identityEvents.sequence, sequence));
      return true;
    });
  }

  private async publicEvent(
    transaction: AccountTransaction,
    event: IdentityEvent,
  ): Promise<NewEvent | undefined> {
    switch (event.type) {
      case 'PasswordResetRequested': {
        const { resetId, ...data } = event.data;
        const code = this.keys.resetCode(resetId);
        if (
          await this.hasValidToken(
            transaction,
            passwordResets,
            resetId,
            this.keys.hashResetCode(resetId, code),
          )
        ) {
          return { type: event.type, version: 1, data: { ...data, code } };
        }
        return;
      }
      case 'EmailVerificationRequested': {
        const { verificationId, ...data } = event.data;
        const code = this.keys.verificationCode(verificationId);
        if (
          await this.hasValidToken(
            transaction,
            emailVerifications,
            verificationId,
            this.keys.hashVerificationCode(verificationId, code),
          )
        ) {
          return { type: event.type, version: 2, data: { ...data, code } };
        }
        return;
      }
      case 'RegistrationApproved':
      case 'UserInvited': {
        const { invitationId, ...data } = event.data;
        const token = this.keys.invitationToken(invitationId);
        if (await this.hasValidToken(transaction, invitations, invitationId, hashToken(token))) {
          return {
            type: event.type,
            version: event.type === 'RegistrationApproved' ? 2 : 1,
            data: { ...data, token },
          };
        }
        return;
      }
      case 'SubscriptionRecoveryRequested': {
        const { linkId, ...data } = event.data;
        const token = this.keys.renewalRecoveryToken(linkId);
        const [link] = await transaction
          .select({ id: renewalRecoveryLinks.id })
          .from(renewalRecoveryLinks)
          .where(
            and(
              eq(renewalRecoveryLinks.id, linkId),
              eq(renewalRecoveryLinks.tokenHash, hashToken(token)),
              gt(renewalRecoveryLinks.expiresAt, new Date()),
            ),
          );
        if (link) return { type: event.type, version: 1, data: { ...data, token } };
        return;
      }
      case 'SubscriptionRenewalFailed':
        return { ...event, version: 2 };
      default:
        return { ...event, version: 1 };
    }
  }

  private async hasValidToken(
    transaction: AccountTransaction,
    table: typeof passwordResets | typeof emailVerifications | typeof invitations,
    id: string,
    tokenHash: string,
  ) {
    const [token] = await transaction
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.id, id),
          eq(table.tokenHash, tokenHash),
          isNull(table.usedAt),
          gt(table.expiresAt, new Date()),
        ),
      );
    return Boolean(token);
  }
}
