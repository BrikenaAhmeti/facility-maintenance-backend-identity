import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { userState } from './auth/account-store';
import { clientState } from './clients/client-store';
import { Database } from './database/database';
import { organizations, users } from './database/identity-schema';
import { EventReplay, replayEvents } from './shared/event-replay';
import { SharedModule } from './shared/shared-module';

@Injectable()
class IdentityReplay extends EventReplay {
  constructor(private readonly database: Database) {
    super();
  }

  async *events() {
    const { clients, accounts } = await this.database.client.transaction(
      async (transaction) => {
        const clients = await transaction.select().from(organizations).orderBy(organizations.id);
        const accounts = await transaction.query.users.findMany({
          columns: { passwordHash: false },
          orderBy: users.id,
        });
        return { clients, accounts };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    for (const client of clients) {
      yield { type: 'ClientUpdated', version: 1, data: clientState(client) };
    }
    for (const account of accounts) {
      yield { type: 'UserUpdated', version: 1, data: userState(account) };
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
