import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { isOrganizationActive, userState } from './auth/account-store';
import { readClientSnapshots } from './clients/client-snapshots';
import { clientState } from './clients/client-store';
import { Database } from './database/database';
import { clientAccessRevisions, organizations, users } from './database/identity-schema';
import { EventReplay, replayEvents } from './shared/event-replay';
import { SharedModule } from './shared/shared-module';
import { platformTeamMember } from './users/team-member';

@Injectable()
export class IdentityReplay extends EventReplay {
  constructor(private readonly database: Database) {
    super();
  }

  async *events() {
    const { clients, accounts, snapshots } = await this.database.client.transaction(
      async (transaction) => {
        const clients = await transaction.select().from(organizations).orderBy(organizations.id);
        const accounts = await transaction.query.users.findMany({
          columns: { passwordHash: false },
          orderBy: users.id,
        });
        const revisions = await transaction.select().from(clientAccessRevisions);
        const versions = new Map(
          revisions.map(({ organizationId, revision }) => [organizationId, revision]),
        );
        const snapshots = [];
        for (const client of clients) {
          snapshots.push(
            await readClientSnapshots(transaction, client, versions.get(client.id) ?? 0),
          );
        }
        return { clients, accounts, snapshots };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    for (const client of clients) {
      yield { type: 'ClientUpdated', version: 1, data: clientState(client) } as const;
    }
    const activeOrganizations = new Set(clients.filter(isOrganizationActive).map(({ id }) => id));
    for (const account of accounts) {
      yield {
        type: 'UserUpdated',
        version: 1,
        data: userState(
          account,
          !account.organizationId || activeOrganizations.has(account.organizationId),
        ),
      } as const;
      if (!account.organizationId) {
        yield {
          type: 'PlatformTeamMemberSnapshot',
          version: 1,
          data: platformTeamMember(account, account.teamRevision),
        } as const;
      }
    }
    for (const { access, entitlement, team } of snapshots) {
      yield { type: 'ClientAccessSnapshot', version: 1, data: access } as const;
      yield { type: 'ClientPlanSnapshot', version: 1, data: entitlement } as const;
      yield { type: 'ClientTeamSnapshot', version: 1, data: team } as const;
    }
  }
}

@Module({
  imports: [SharedModule.forService('identity')],
  providers: [Database, { provide: EventReplay, useClass: IdentityReplay }],
})
class ReplayModule {}

async function run() {
  if (existsSync('.env')) loadEnvFile();
  const app = await NestFactory.createApplicationContext(ReplayModule, {
    abortOnError: false,
    logger: false,
  });
  try {
    console.log(`Published ${await replayEvents(app)} events`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
