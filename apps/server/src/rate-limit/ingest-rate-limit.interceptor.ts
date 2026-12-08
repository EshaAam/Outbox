import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import type { Observable } from 'rxjs';

import type { AppConfig } from '../config/config.js';
import { APP_CONFIG } from '../config/config.module.js';
import { ApiError } from '../http/errors.js';
import { REDIS } from '../redis/redis.module.js';

const WINDOW_SECONDS = 60;

/**
 * Per-key and per-organization limits on ingestion (design §12.6).
 *
 * Counters live in Redis so every API process shares them. Ingestion must not
 * depend on Redis, though: when it is unavailable or slow, each limiter falls
 * back to an in-memory one (`insuranceLimiter`), so requests keep flowing,
 * bounded per process instead of globally.
 *
 * rate-limiter-flexible counts per fixed 60 s window (the design said token
 * bucket): at a window edge a client can briefly send up to 2× the limit,
 * acceptable for abuse protection.
 *
 * An interceptor runs after the auth guard and before body validation, so
 * every authenticated request counts, including invalid ones.
 */
@Injectable()
export class IngestRateLimitInterceptor implements NestInterceptor {
  private readonly perKey: RateLimiterRedis;
  private readonly perOrg: RateLimiterRedis;

  constructor(@Inject(REDIS) redis: Redis, @Inject(APP_CONFIG) config: AppConfig) {
    this.perKey = limiter(redis, 'rl:ingest:key', config.ingestRateLimitPerKey);
    this.perOrg = limiter(redis, 'rl:ingest:org', config.ingestRateLimitPerOrg);
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    // The guard has run, so auth is set; its IDs are the only Redis keys (no secrets).
    if (request.auth === undefined) throw new Error('rate limit before authentication');

    const byKey = await consume(this.perKey, request.auth.apiKeyId);
    const byOrg = await consume(this.perOrg, request.auth.organizationId);
    // Report whichever limit is closer to running out.
    const tightest = byKey.result.remainingPoints <= byOrg.result.remainingPoints ? byKey : byOrg;
    void reply.headers(rateLimitHeaders(tightest.limit, tightest.result));
    return next.handle();
  }
}

function limiter(redis: Redis, keyPrefix: string, points: number): RateLimiterRedis {
  return new RateLimiterRedis({
    storeClient: redis,
    keyPrefix,
    points,
    duration: WINDOW_SECONDS,
    // Use the insurance limiter at once when Redis isn't connected, instead of
    // attempting a command that is bound to fail.
    rejectIfRedisNotReady: true,
    insuranceLimiter: new RateLimiterMemory({ keyPrefix, points, duration: WINDOW_SECONDS }),
  });
}

async function consume(
  limiter: RateLimiterRedis,
  key: string,
): Promise<{ limit: number; result: RateLimiterRes }> {
  try {
    return { limit: limiter.points, result: await limiter.consume(key) };
  } catch (rejection) {
    // A RateLimiterRes rejection means "over the limit". With the insurance
    // limiter in place, store errors never reach here; anything else is a bug.
    if (!(rejection instanceof RateLimiterRes)) throw rejection;
    const headers = rateLimitHeaders(limiter.points, rejection);
    throw new ApiError(
      'rate_limited',
      `Too many events; retry after ${headers['ratelimit-reset']} s.`,
      undefined,
      // Retry-After only on the 429: on success it would tell clients to wait.
      { ...headers, 'retry-after': headers['ratelimit-reset'] },
    );
  }
}

/** RateLimit-* headers (IETF httpapi-ratelimit-headers draft), as design §13.1 lists. */
function rateLimitHeaders(
  limit: number,
  result: RateLimiterRes,
): { 'ratelimit-limit': string; 'ratelimit-remaining': string; 'ratelimit-reset': string } {
  return {
    'ratelimit-limit': String(limit),
    'ratelimit-remaining': String(Math.max(0, result.remainingPoints)),
    'ratelimit-reset': String(Math.max(1, Math.ceil(result.msBeforeNext / 1000))),
  };
}
