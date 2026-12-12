import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { Database } from '../database/database';
import { identityEvents, passwordResets } from '../database/identity-schema';
import { EventPublisher } from '../shared/event-publisher';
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
      const envelope = { eventId, version: 1, occurredAt: occurredAt.toISOString() };
      if (event.type === 'PasswordResetRequested') {
        const { resetId, ...data } = event.data;
        const code = this.keys.resetCode(resetId);
        const [reset] = await transaction
          .select({ id: passwordResets.id })
          .from(passwordResets)
          .where(
            and(
              eq(passwordResets.id, resetId),
              eq(passwordResets.tokenHash, this.keys.hashResetCode(resetId, code)),
              isNull(passwordResets.usedAt),
              gt(passwordResets.expiresAt, new Date()),
            ),
          );
        if (reset)
          await this.publisher.publish({ ...envelope, type: event.type, data: { ...data, code } });
      } else {
        await this.publisher.publish({ ...envelope, ...event });
      }
      await transaction.delete(identityEvents).where(eq(identityEvents.sequence, sequence));
      return true;
    });
  }
}
