import { Controller, Get, Inject, Logger, Module, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type pg from 'pg';

import { Public } from '../auth/auth.decorators.js';
import { PG_POOL } from '../database/database.module.js';

const READINESS_TIMEOUT_MS = 2000;

type ReadinessBody =
  | { status: 'ready'; checks: { postgres: 'up' } }
  | { status: 'unavailable'; checks: { postgres: 'down' } };

/**
 * Mounted in every role, so worker- and dispatcher-only containers can be
 * health-checked too.
 */
@Public()
@Controller()
export class HealthController {
  private readonly logger = new Logger('Health');

  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /** Liveness: the process is up and serving. Checks no dependencies. */
  @Get('healthz')
  healthz(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness: Postgres answers. Redis isn't checked yet; nothing uses it
   * until BullMQ arrives (M2), and even then it is reported, not required.
   */
  // Health bodies are a contract with orchestrators, not API errors, so the 503
  // is set here directly rather than thrown (which would become problem+json).
  @Get('readyz')
  async readyz(@Res({ passthrough: true }) reply: FastifyReply): Promise<ReadinessBody> {
    try {
      await withTimeout(this.pool.query('SELECT 1'), READINESS_TIMEOUT_MS);
      return { status: 'ready', checks: { postgres: 'up' } };
    } catch (error) {
      this.logger.warn({ err_code: errorCode(error) }, 'readiness check failed: Postgres');
      void reply.status(503);
      return { status: 'unavailable', checks: { postgres: 'down' } };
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
