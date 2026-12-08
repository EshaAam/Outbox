import { Controller, Get, Inject, Logger, Module, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';

import { Public } from '../auth/auth.decorators.js';
import { PG_POOL } from '../database/database.module.js';
import { REDIS } from '../redis/redis.module.js';

const READINESS_TIMEOUT_MS = 2000;
const REDIS_PING_TIMEOUT_MS = 500;

type Check = 'up' | 'down';

interface ReadinessBody {
  status: 'ready' | 'unavailable';
  checks: { postgres: Check; redis: Check };
}

/**
 * Mounted in every role, so worker- and dispatcher-only containers can be
 * health-checked too.
 */
@Public()
@Controller()
export class HealthController {
  private readonly logger = new Logger('Health');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** Liveness: the process is up and serving. Checks no dependencies. */
  @Get('healthz')
  healthz(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness depends on Postgres only, the source of truth. Redis is
   * reported but never makes the process unready: ingestion keeps working
   * without it (design §12.6, §13.2), and Redis state is reconstructible.
   */
  // Health bodies are a contract with orchestrators, not API errors, so the 503
  // is set here directly rather than thrown (which would become problem+json).
  @Get('readyz')
  async readyz(@Res({ passthrough: true }) reply: FastifyReply): Promise<ReadinessBody> {
    const [postgres, redis] = await Promise.all([
      this.check('Postgres', () => this.pool.query('SELECT 1'), READINESS_TIMEOUT_MS),
      this.check('Redis', () => this.redis.ping(), REDIS_PING_TIMEOUT_MS),
    ]);
    if (postgres === 'down') void reply.status(503);
    return { status: postgres === 'up' ? 'ready' : 'unavailable', checks: { postgres, redis } };
  }

  private async check(name: string, probe: () => Promise<unknown>, ms: number): Promise<Check> {
    try {
      await withTimeout(probe(), ms);
      return 'up';
    } catch (error) {
      this.logger.warn({ err_code: errorCode(error) }, `readiness check: ${name} down`);
      return 'down';
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(ms)} ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return error instanceof Error ? error.message : 'unknown';
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
