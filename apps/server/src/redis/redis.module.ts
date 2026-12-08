import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Redis } from 'ioredis';

import type { AppConfig } from '../config/config.js';
import { APP_CONFIG } from '../config/config.module.js';

export const REDIS = Symbol('REDIS');

/**
 * Redis is disposable here (invariant 1): it holds only counters now and job
 * IDs later, all reconstructible from Postgres. So the client is set up to fail
 * fast rather than wait for it: callers fall back (the rate limiter's in-memory
 * insurance) instead of queueing requests behind a Redis outage.
 */
export function createRedis(config: AppConfig): Redis {
  return new Redis(config.redisUrl, {
    // Commands issued while disconnected fail immediately instead of queueing.
    enableOfflineQueue: false,
    // A connected but unresponsive Redis can't stall a request longer than this.
    commandTimeout: 500,
    connectTimeout: 2000,
    maxRetriesPerRequest: 1,
    // Keep reconnecting in the background, at most every 2 s.
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
}

/** Owns the process's one Redis connection, like DatabaseLifecycle owns the pool. */
@Injectable()
class RedisLifecycle implements OnApplicationShutdown {
  private readonly logger = new Logger('Redis');
  // Log transitions, not every reconnect attempt, so an outage is one warning.
  private reportedDown = false;

  constructor(@Inject(REDIS) private readonly redis: Redis) {
    // Without a listener, connection errors would surface as unhandled events.
    redis.on('error', (error: Error & { code?: string }) => {
      if (this.reportedDown) return;
      this.reportedDown = true;
      this.logger.warn({ err_code: error.code }, 'Redis unavailable; retrying in the background');
    });
    redis.on('ready', () => {
      if (this.reportedDown) this.logger.log('Redis available again');
      this.reportedDown = false;
    });
  }

  async onApplicationShutdown(): Promise<void> {
    // QUIT needs a live connection; otherwise just stop reconnecting.
    if (this.redis.status === 'ready') {
      await this.redis.quit().catch(() => {
        this.redis.disconnect();
      });
    } else {
      this.redis.disconnect();
    }
  }
}

@Global()
@Module({
  providers: [{ provide: REDIS, inject: [APP_CONFIG], useFactory: createRedis }, RedisLifecycle],
  exports: [REDIS],
})
export class RedisModule {}
