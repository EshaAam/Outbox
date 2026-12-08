import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createPrismaClient, type PrismaClient } from '@outbox/db';
import pg from 'pg';

import type { AppConfig } from '../config/config.js';
import { APP_CONFIG } from '../config/config.module.js';

export const PG_POOL = Symbol('PG_POOL');
export const PRISMA = Symbol('PRISMA');

export function createPool(config: AppConfig): pg.Pool {
  return new pg.Pool({
    connectionString: config.databaseUrl,
    // Small on purpose: free-tier Postgres allows few connections, and no
    // transaction is ever held across network I/O (design §9.4, invariant 2).
    max: 5,
    // Fail fast instead of queueing forever when Postgres is unreachable, so
    // /readyz reports 503 promptly.
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 10_000,
    application_name: `outbox-${config.roles.join('+')}`,
  });
}

/**
 * Owns the lifecycle of the process's only pg pool (ADR-0002).
 *
 * Ownership rule: this module creates the pool and is the only code that calls
 * pool.end(). Everything that talks to Postgres takes the pool via PG_POOL, and
 * Prisma runs on that same pool via createPrismaClient(), so the process never
 * opens a second, independently sized pool.
 */
@Injectable()
class DatabaseLifecycle implements OnApplicationShutdown {
  private readonly logger = new Logger('Database');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {
    // An idle client whose connection drops (e.g. Postgres restarts) emits
    // 'error' on the pool. Without a listener Node treats it as unhandled and
    // crashes the process. The pool discards that client, and the next query
    // opens a fresh connection.
    this.pool.on('error', (error: Error & { code?: string }) => {
      this.logger.warn({ err_code: error.code }, 'idle Postgres connection failed');
    });
  }

  // Runs after Nest has closed the HTTP server, so in-flight requests can still
  // use the pool while they finish. Prisma first: it borrows from the pool, and
  // its disconnect leaves the pool open for us to close.
  async onApplicationShutdown(): Promise<void> {
    await this.prisma.$disconnect();
    await this.pool.end();
    this.logger.log('Postgres pool closed');
  }
}

@Global()
@Module({
  providers: [
    { provide: PG_POOL, inject: [APP_CONFIG], useFactory: createPool },
    { provide: PRISMA, inject: [PG_POOL], useFactory: createPrismaClient },
    DatabaseLifecycle,
  ],
  exports: [PG_POOL, PRISMA],
})
export class DatabaseModule {}
