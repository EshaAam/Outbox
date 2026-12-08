import { describe, expect, it } from 'vitest';

import {
  generateApiKey,
  hashApiKey,
  isApiKeyScope,
  parseApiKey,
  parseBearer,
  randomBase62,
} from './api-key.js';

const KEY = /^obx_sk_[0-9A-Za-z]{8}_[0-9A-Za-z]{32}$/;

describe('generateApiKey', () => {
  it('produces obx_sk_<8>_<32> keys whose lookup prefix is embedded', () => {
    const { key, lookupPrefix } = generateApiKey();
    expect(key).toMatch(KEY);
    expect(key.slice(7, 15)).toBe(lookupPrefix);
  });

  it('never repeats a key or a lookup prefix over 10,000 keys', () => {
    const keys = Array.from({ length: 10_000 }, () => generateApiKey());
    expect(new Set(keys.map((k) => k.key)).size).toBe(10_000);
    expect(new Set(keys.map((k) => k.lookupPrefix)).size).toBe(10_000);
    expect(keys.every((k) => KEY.test(k.key))).toBe(true);
  });
});

describe('randomBase62', () => {
  it('returns exactly the requested length', () => {
    for (const length of [1, 8, 32, 100]) expect(randomBase62(length)).toHaveLength(length);
  });

  // Loose statistical check that rejection sampling removed the modulo bias:
  // with bias, '0'..'7' (byte % 62 for bytes 248..255) would be ~25% more common.
  it('uses all 62 symbols roughly uniformly', () => {
    const sample = randomBase62(124_000);
    const counts = new Map<string, number>();
    for (const symbol of sample) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);

    expect(counts.size).toBe(62);
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(1700); // expected 2000 each
      expect(count).toBeLessThan(2300);
    }
  });
});

describe('parseApiKey', () => {
  it('returns the lookup prefix of a valid key', () => {
    const { key, lookupPrefix } = generateApiKey();
    expect(parseApiKey(key)).toBe(lookupPrefix);
  });

  it.each([
    ['empty', ''],
    ['wrong product prefix', 'xyz_sk_ABCDEFGH_' + 'a'.repeat(32)],
    ['short secret', 'obx_sk_ABCDEFGH_' + 'a'.repeat(31)],
    ['long secret', 'obx_sk_ABCDEFGH_' + 'a'.repeat(33)],
    ['short prefix', 'obx_sk_ABCDEFG_' + 'a'.repeat(32)],
    ['non-base62', 'obx_sk_ABCDEFG-_' + 'a'.repeat(32)],
    ['trailing newline', 'obx_sk_ABCDEFGH_' + 'a'.repeat(32) + '\n'],
  ])('rejects %s', (_label, candidate) => {
    expect(parseApiKey(candidate)).toBeUndefined();
  });
});

describe('parseBearer', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
  ])('extracts the token from %j', (header, token) => {
    expect(parseBearer(header)).toBe(token);
  });

  it.each([undefined, '', 'Bearer', 'Bearer ', 'Basic abc', 'Bearer a b', 'abc'])(
    'rejects %j',
    (header) => {
      expect(parseBearer(header)).toBeUndefined();
    },
  );
});

describe('hashApiKey', () => {
  const pepper = 'p'.repeat(32);

  it('is a deterministic 32-byte HMAC', () => {
    const hash = hashApiKey('obx_sk_x', pepper);
    expect(hash).toHaveLength(32);
    expect(hashApiKey('obx_sk_x', pepper).equals(hash)).toBe(true);
  });

  it('depends on both the key and the pepper', () => {
    const base = hashApiKey('obx_sk_x', pepper);
    expect(hashApiKey('obx_sk_y', pepper).equals(base)).toBe(false);
    expect(hashApiKey('obx_sk_x', 'q'.repeat(32)).equals(base)).toBe(false);
  });
});

describe('isApiKeyScope', () => {
  it('accepts the five designed scopes only', () => {
    expect(isApiKeyScope('events:write')).toBe(true);
    expect(isApiKeyScope('deliveries:replay')).toBe(true);
    expect(isApiKeyScope('admin')).toBe(false);
    expect(isApiKeyScope('EVENTS:WRITE')).toBe(false);
  });
});
