import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PrismaClient } from '@outbox/db';
import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createApp } from '../app.js';
import { issueApiKey } from '../auth/issue-api-key.js';
import { PRISMA } from '../database/database.module.js';
import { REDIS } from '../redis/redis.module.js';
import { TEST_API_KEY_PEPPER, testConfig } from '../testing/test-config.js';

const PER_KEY = 3;
const PER_ORG = 5;

describe('ingestion rate limiting with a real Redis', () => {
  let redisContainer: StartedTestContainer | undefined;
  let app: NestFastifyApplication | undefined;
  let prisma: PrismaClient | undefined;

  beforeAll(async () => {
    // Same image as compose.yaml.
    redisContainer = await new GenericContainer('redis:7.4.12-bookworm')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start();
    const redisUrl = `redis://${redisContainer.getHost()}:${String(redisContainer.getMappedPort(6379))}`;
    app = await createApp(
      testConfig({
        databaseUrl: inject('databaseUrl'),
        redisUrl,
        ingestRateLimitPerKey: PER_KEY,
        ingestRateLimitPerOrg: PER_ORG,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get<PrismaClient>(PRISMA);
    // Wait for the app's Redis connection. Until it is ready, the limiter
    // (correctly) uses its in-memory fallback, whose counts differ from
    // Redis's, which made the countdown test flaky under load.
    const redis = app.get<Redis>(REDIS);
    if (redis.status !== 'ready') {
      await new Promise<void>((resolve) =>
        redis.once('ready', () => {
          resolve();
        }),
      );
    }
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await redisContainer?.stop();
  });

  async function newOrgKeys(count: number): Promise<{ organizationId: string; keys: string[] }> {
    if (!prisma) throw new Error('setup did not complete');
    const slug = `org-${crypto.randomUUID().slice(0, 8)}`;
    const organizationId = (await prisma.organization.create({ data: { name: slug, slug } })).id;
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      const issued = await issueApiKey(prisma, TEST_API_KEY_PEPPER, {
        organizationId,
        name: `k${String(i)}`,
        scopes: ['events:write'],
      });
      keys.push(issued.key);
    }
    return { organizationId, keys };
  }

  function post(apiKey: string, body: unknown = { type: 'a.b', data: {} }) {
    if (!app) throw new Error('setup did not complete');
    return app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
  }

  it('counts down per key, then answers 429 with Retry-After and RateLimit headers', async () => {
    const { keys } = await newOrgKeys(1);
    const key = keys[0] ?? '';

    const remaining: string[] = [];
    for (let i = 0; i < PER_KEY; i++) {
      const response = await post(key);
      expect(response.statusCode).toBe(202);
      expect(response.headers['ratelimit-limit']).toBe(String(PER_KEY));
      expect(response.headers['retry-after']).toBeUndefined();
      remaining.push(String(response.headers['ratelimit-remaining']));
    }
    expect(remaining).toEqual(['2', '1', '0']);

    const limited = await post(key);
    expect(limited.statusCode).toBe(429);
    expect(limited.json<{ code: string }>().code).toBe('rate_limited');
    expect(limited.headers['ratelimit-remaining']).toBe('0');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
  });

  it('applies the organization limit across all of its keys', async () => {
    const { keys } = await newOrgKeys(2);
    const [first = '', second = ''] = keys;

    for (let i = 0; i < PER_KEY; i++) expect((await post(first)).statusCode).toBe(202);
    expect((await post(second)).statusCode).toBe(202);
    expect((await post(second)).statusCode).toBe(202); // 5th event: the org limit
    const limited = await post(second); // second key is under its own limit (3)

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['ratelimit-limit']).toBe(String(PER_ORG));
  });

  it('keeps organizations independent', async () => {
    const busy = await newOrgKeys(1);
    for (let i = 0; i <= PER_KEY; i++) await post(busy.keys[0] ?? '');
    const quiet = await newOrgKeys(1);

    expect((await post(quiet.keys[0] ?? '')).statusCode).toBe(202);
  });

  it('counts invalid requests too (the limit runs before body validation)', async () => {
    const { keys } = await newOrgKeys(1);
    const key = keys[0] ?? '';

    for (let i = 0; i < PER_KEY; i++) {
      expect((await post(key, { type: 'BAD', data: {} })).statusCode).toBe(400);
    }
    expect((await post(key)).statusCode).toBe(429);
  });

  it('stores only counters keyed by IDs in Redis, never credentials', async () => {
    if (!redisContainer) throw new Error('setup did not complete');
    const { organizationId, keys } = await newOrgKeys(1);
    await post(keys[0] ?? '');

    const inspector = new Redis(redisContainer.getMappedPort(6379), redisContainer.getHost());
    try {
      const stored = await inspector.keys('rl:ingest:*');
      expect(stored).toContain(`rl:ingest:org:${organizationId}`);
      expect(stored.every((key) => /^rl:ingest:(key|org):[0-9a-f-]{36}$/.test(key))).toBe(true);
      expect(stored.join(' ')).not.toContain('obx_sk_');
    } finally {
      inspector.disconnect();
    }
  });

  // Last: it stops the Redis container.
  it('keeps accepting events when Redis goes away, limited per process, without waiting on it', async () => {
    if (!redisContainer || !app) throw new Error('setup did not complete');
    await redisContainer.stop();
    redisContainer = undefined;

    const { keys } = await newOrgKeys(1);
    const key = keys[0] ?? '';
    const statuses: number[] = [];
    let slowest = 0;
    for (let i = 0; i <= PER_KEY; i++) {
      const started = performance.now();
      statuses.push((await post(key)).statusCode);
      slowest = Math.max(slowest, performance.now() - started);
    }

    // The in-memory insurance limiter takes over with the same limits.
    expect(statuses).toEqual([202, 202, 202, 429]);
    // Far below the 500 ms command timeout: requests don't queue behind Redis.
    expect(slowest).toBeLessThan(500);

    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready', checks: { postgres: 'up', redis: 'down' } });
  });
});
