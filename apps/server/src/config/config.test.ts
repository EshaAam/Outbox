import { describe, expect, it } from 'vitest';

import { allRoleCombinations } from '../testing/role-combinations.js';
import { type AppConfig, DEVELOPMENT_API_KEY_PEPPER, loadConfig } from './config.js';

const PEPPER = 'a-test-pepper-that-is-at-least-32-bytes-long';
const BASE = {
  DATABASE_URL: 'postgres://outbox:outbox@127.0.0.1:5432/outbox',
  OUTBOX_API_KEY_PEPPER: PEPPER,
  REDIS_URL: 'redis://127.0.0.1:6379',
};

function ok(env: Record<string, string | undefined>): AppConfig {
  const result = loadConfig(env);
  if (!result.ok) throw new Error(`expected valid config, got: ${result.errors.join('; ')}`);
  return result.config;
}

function errors(env: Record<string, string | undefined>): string[] {
  const result = loadConfig(env);
  if (result.ok) throw new Error('expected config to be rejected');
  return result.errors;
}

describe('loadConfig: defaults', () => {
  it('applies documented defaults when only DATABASE_URL is set', () => {
    expect(ok(BASE)).toEqual({
      nodeEnv: 'development',
      roles: ['api', 'dispatcher', 'worker'],
      host: '127.0.0.1',
      port: 3000,
      databaseUrl: BASE.DATABASE_URL,
      apiKeyPepper: PEPPER,
      redisUrl: BASE.REDIS_URL,
      ingestRateLimitPerKey: 300,
      ingestRateLimitPerOrg: 600,
      logLevel: 'info',
      shutdownTimeoutMs: 10000,
      allowPrivateTargets: false,
      allowInsecureHttp: false,
      failpoints: undefined,
    });
  });

  it('treats empty strings as unset', () => {
    expect(ok({ ...BASE, PORT: '', OUTBOX_ROLES: '' }).port).toBe(3000);
  });
});

describe('loadConfig: OUTBOX_ROLES', () => {
  it('generates exactly 7 combinations', () => {
    expect(allRoleCombinations()).toHaveLength(7);
  });

  it.each(allRoleCombinations().map((combo) => [combo.join(','), combo]))(
    'accepts %s',
    (raw, combo) => {
      expect(ok({ ...BASE, OUTBOX_ROLES: raw }).roles).toEqual(combo);
    },
  );

  it('tolerates whitespace and keeps the given order', () => {
    expect(ok({ ...BASE, OUTBOX_ROLES: ' worker , api ' }).roles).toEqual(['worker', 'api']);
  });

  it.each([
    ['unknown role', 'api,bogus'],
    ['duplicate role', 'api,api'],
    ['only separators', ' , ,'],
  ])('rejects %s', (_label, raw) => {
    expect(errors({ ...BASE, OUTBOX_ROLES: raw }).join('\n')).toMatch(/^OUTBOX_ROLES/m);
  });
});

describe('loadConfig: DATABASE_URL', () => {
  it.each(['postgres://u:p@db:5432/outbox', 'postgresql://u:p@db:5432/outbox'])(
    'accepts %s',
    (url) => {
      expect(ok({ ...BASE, DATABASE_URL: url }).databaseUrl).toBe(url);
    },
  );

  it('is required', () => {
    expect(errors({ ...BASE, DATABASE_URL: undefined })).toEqual(['DATABASE_URL: is required']);
  });

  it.each(['mysql://u:p@db/outbox', 'not a url', 'redis://localhost:6379'])('rejects %s', (url) => {
    expect(errors({ ...BASE, DATABASE_URL: url })).toEqual([
      'DATABASE_URL: must be a postgres:// or postgresql:// URL',
    ]);
  });
});

describe('loadConfig: other values', () => {
  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['PORT', '3000.5'],
    ['LOG_LEVEL', 'verbose'],
    ['NODE_ENV', 'staging'],
    ['SHUTDOWN_TIMEOUT_MS', '10'],
  ])('rejects %s=%s', (key, value) => {
    expect(errors({ ...BASE, [key]: value }).join('\n')).toMatch(new RegExp(`^${key}: `, 'm'));
  });
});

describe('loadConfig: development-only flags', () => {
  const FLAGS = [
    ['OUTBOX_ALLOW_PRIVATE_TARGETS', 'allowPrivateTargets'],
    ['OUTBOX_ALLOW_INSECURE_HTTP', 'allowInsecureHttp'],
  ] as const;

  describe.each(FLAGS)('%s', (flag, field) => {
    it.each(['development', 'test'])('may be true in %s', (nodeEnv) => {
      expect(ok({ ...BASE, NODE_ENV: nodeEnv, [flag]: 'true' })[field]).toBe(true);
    });

    it('is refused when true in production', () => {
      expect(errors({ ...BASE, NODE_ENV: 'production', [flag]: 'true' })).toEqual([
        `${flag}: is a development-only flag and must not be true in production`,
      ]);
    });

    it('may be explicitly false in production', () => {
      expect(ok({ ...BASE, NODE_ENV: 'production', [flag]: 'false' })[field]).toBe(false);
    });

    it.each(['development', 'test', 'production'])(
      'rejects a non-boolean string in %s',
      (nodeEnv) => {
        for (const bad of ['ture', 'TRUE', '1', 'yes']) {
          expect(errors({ ...BASE, NODE_ENV: nodeEnv, [flag]: bad }).join('\n')).toMatch(
            new RegExp(`^${flag}: `, 'm'),
          );
        }
      },
    );
  });

  it('allows OUTBOX_FAILPOINTS outside production', () => {
    expect(ok({ ...BASE, NODE_ENV: 'test', OUTBOX_FAILPOINTS: 'a=exit' }).failpoints).toBe(
      'a=exit',
    );
  });

  it('refuses any OUTBOX_FAILPOINTS value in production', () => {
    expect(errors({ ...BASE, NODE_ENV: 'production', OUTBOX_FAILPOINTS: 'a=exit' })).toEqual([
      'OUTBOX_FAILPOINTS: failpoints are a test-only feature and must not be set in production',
    ]);
  });
});

describe('loadConfig: secrets never appear in errors', () => {
  const SECRET = 'S3cr3t-Pa55w0rd';

  it.each([
    ['malformed URL with a password', `postgres://outbox:${SECRET}@db:notaport/outbox`],
    ['wrong scheme with a password', `mysql://outbox:${SECRET}@db/outbox`],
  ])('%s', (_label, url) => {
    const output = errors({ ...BASE, DATABASE_URL: url, PORT: 'abc' }).join('\n');
    expect(output).toContain('DATABASE_URL');
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(url);
  });
});

describe('loadConfig: OUTBOX_API_KEY_PEPPER', () => {
  it('is required', () => {
    expect(errors({ ...BASE, OUTBOX_API_KEY_PEPPER: undefined })).toEqual([
      'OUTBOX_API_KEY_PEPPER: is required',
    ]);
  });

  it('must be at least 32 bytes', () => {
    expect(errors({ ...BASE, OUTBOX_API_KEY_PEPPER: 'x'.repeat(31) })).toEqual([
      'OUTBOX_API_KEY_PEPPER: must be at least 32 bytes',
    ]);
    expect(ok({ ...BASE, OUTBOX_API_KEY_PEPPER: 'x'.repeat(32) }).apiKeyPepper).toHaveLength(32);
  });

  it.each(['development', 'test'])('allows the public development value in %s', (nodeEnv) => {
    const config = ok({
      ...BASE,
      NODE_ENV: nodeEnv,
      OUTBOX_API_KEY_PEPPER: DEVELOPMENT_API_KEY_PEPPER,
    });
    expect(config.apiKeyPepper).toBe(DEVELOPMENT_API_KEY_PEPPER);
  });

  it('refuses the public development value in production', () => {
    expect(
      errors({
        ...BASE,
        NODE_ENV: 'production',
        OUTBOX_API_KEY_PEPPER: DEVELOPMENT_API_KEY_PEPPER,
      }),
    ).toEqual([
      'OUTBOX_API_KEY_PEPPER: is the public development value and must not be used in production',
    ]);
  });

  it('never echoes the pepper in an error', () => {
    const short = 'secret-but-too-short';
    expect(errors({ ...BASE, OUTBOX_API_KEY_PEPPER: short }).join('\n')).not.toContain(short);
  });
});

describe('loadConfig: REDIS_URL and rate limits', () => {
  it('is required', () => {
    expect(errors({ ...BASE, REDIS_URL: undefined })).toEqual(['REDIS_URL: is required']);
  });

  it.each(['redis://localhost:6379', 'rediss://user:pw@cache.example:6380/0'])(
    'accepts %s',
    (url) => {
      expect(ok({ ...BASE, REDIS_URL: url }).redisUrl).toBe(url);
    },
  );

  it('rejects other schemes without echoing the URL', () => {
    const url = 'http://user:Redis-Secret-9@cache:6379';
    const output = errors({ ...BASE, REDIS_URL: url });
    expect(output).toEqual(['REDIS_URL: must be a redis:// or rediss:// URL']);
    expect(output.join('\n')).not.toContain('Redis-Secret-9');
  });

  it('reads per-minute ingestion limits', () => {
    const config = ok({
      ...BASE,
      OUTBOX_INGEST_RATE_LIMIT_PER_KEY: '50',
      OUTBOX_INGEST_RATE_LIMIT_PER_ORG: '80',
    });
    expect([config.ingestRateLimitPerKey, config.ingestRateLimitPerOrg]).toEqual([50, 80]);
  });

  it.each(['0', '-5', '1.5', 'lots'])('rejects limit %s', (value) => {
    expect(errors({ ...BASE, OUTBOX_INGEST_RATE_LIMIT_PER_KEY: value }).join('\n')).toMatch(
      /^OUTBOX_INGEST_RATE_LIMIT_PER_KEY: /,
    );
  });
});
