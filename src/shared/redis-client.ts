import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { SharedConfig } from './shared-config';

@Injectable()
export class RedisClient extends Redis implements OnModuleDestroy {
  constructor(config: SharedConfig) {
    super(config.redisUrl, {
      lazyConnect: true,
      commandTimeout: 2_000,
      maxRetriesPerRequest: 1,
    });
    const logger = new Logger(RedisClient.name);
    this.on('error', (error: Error) => logger.error(error));
  }

  onModuleDestroy() {
    this.disconnect();
  }
}
