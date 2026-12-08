import type { AppConfig } from '../config/config.js';

/** A pepper that exists only in tests (at least 32 bytes, like the real rule). */
export const TEST_API_KEY_PEPPER = 'test-only-api-key-pepper-0123456789abcdef';

/**
 * A valid config for in-process app tests. Defaults point at a database and a
 * Redis that refuse connections (port 1); integration tests override them.
 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    roles: ['api'],
    host: '127.0.0.1',
    port: 0,
    databaseUrl: 'postgres://outbox:outbox@127.0.0.1:1/outbox',
    apiKeyPepper: TEST_API_KEY_PEPPER,
    // Nothing listens on port 1: Redis is "down" unless a test provides one.
    redisUrl: 'redis://127.0.0.1:1',
    ingestRateLimitPerKey: 10_000,
    ingestRateLimitPerOrg: 10_000,
    logLevel: 'silent',
    shutdownTimeoutMs: 5000,
    allowPrivateTargets: false,
    allowInsecureHttp: false,
    failpoints: undefined,
    ...overrides,
  };
}

/** A slug no other test file will use, so files can share one database. */
export function uniqueSlug(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}
