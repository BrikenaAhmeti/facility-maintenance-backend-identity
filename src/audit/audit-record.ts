import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { AccountTransaction } from '../auth/account-store';
import { identityEvents } from '../database/identity-schema';
import { correlationContext } from '../shared/request-context';

export type AuditRecorded = {
  actor: string;
  clientId: string | null;
  action: string;
  target: { type: string; id: string };
  outcome: 'succeeded' | 'failed' | 'denied' | 'requested';
  correlationId: string;
  changedFields: string[];
};

type AuditEntry = Omit<
  AuditRecorded,
  'actor' | 'clientId' | 'target' | 'outcome' | 'correlationId' | 'changedFields'
> & {
  actor?: string;
  clientId?: string | null;
  target: { type: string; id?: string };
  outcome?: AuditRecorded['outcome'];
  changedFields?: readonly string[];
};

const targetId = /^(?:[a-f0-9]{24}|[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const correlationId = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function providedFields(input: object) {
  return Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([field]) => field);
}

export function queueAudit(
  writer: Pick<AccountTransaction, 'insert'>,
  entry: AuditEntry,
  now = new Date(),
) {
  const trace = correlationContext.getStore();
  const data: AuditRecorded = {
    actor: entry.actor && isUUID(entry.actor) ? entry.actor.toLowerCase() : 'system',
    clientId: entry.clientId && isUUID(entry.clientId) ? entry.clientId.toLowerCase() : null,
    action: entry.action,
    target: {
      type: entry.target.type,
      id:
        entry.target.id && targetId.test(entry.target.id)
          ? entry.target.id.toLowerCase()
          : randomUUID(),
    },
    outcome: entry.outcome ?? 'succeeded',
    correlationId: trace && correlationId.test(trace) ? trace : randomUUID(),
    changedFields: [...new Set(entry.changedFields)],
  };
  return writer
    .insert(identityEvents)
    .values({ occurredAt: now, event: { type: 'AuditRecorded', data } });
}
