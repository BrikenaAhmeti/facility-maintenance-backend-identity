import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as checkoutSchema from './checkout-schema';
import { readDatabaseUrl } from './database-url';
import * as identitySchema from './identity-schema';
import * as planCatalogSchema from './plan-catalog-schema';
import * as quoteSchema from './quote-schema';

@Injectable()
export class Database implements OnModuleDestroy {
  private readonly logger = new Logger(Database.name);
  private readonly pool = new Pool({
    connectionString: readDatabaseUrl(),
    connectionTimeoutMillis: 2_000,
  });
  readonly client = drizzle(this.pool, {
    schema: { ...identitySchema, ...planCatalogSchema, ...quoteSchema, ...checkoutSchema },
  });

  constructor() {
    this.pool.on('error', (error: Error) => this.logger.error(error));
  }

  async ping() {
    const query = { text: 'select 1', query_timeout: 2_000 };
    await this.pool.query(query);
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
