import type { AppConfig } from '../config/config.js';

/** A pepper that exists only in tests (at least 32 bytes, like the real rule). */
export const TEST_API_KEY_PEPPER = 'test-only-api-key-pepper-0123456789abcdef';

/**
 * A valid config for in-process app tests. Defaults point at a database that
 * refuses connections (port 1); integration tests override `databaseUrl`.
 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    roles: ['api'],
    host: '127.0.0.1',
    port: 0,
    databaseUrl: 'postgres://outbox:outbox@127.0.0.1:1/outbox',
    apiKeyPepper: TEST_API_KEY_PEPPER,
    logLevel: 'silent',
    shutdownTimeoutMs: 5000,
    allowPrivateTargets: false,
    allowInsecureHttp: false,
    failpoints: undefined,
    ...overrides,
  };
}
