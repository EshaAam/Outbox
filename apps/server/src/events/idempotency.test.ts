import { describe, expect, it } from 'vitest';

import { ApiError } from '../http/errors.js';
import { canonicalJson, parseIdempotencyKey, requestHash } from './idempotency.js';

describe('canonicalJson', () => {
  it('sorts keys at every level and drops whitespace', () => {
    const a = JSON.parse('{ "b": 1, "a": { "y": [1, 2], "x": null } }') as unknown;
    const b = JSON.parse('{"a":{"x":null,"y":[1,2]},"b":1}') as unknown;

    expect(canonicalJson(a)).toBe('{"a":{"x":null,"y":[1,2]},"b":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('keeps array order, which is meaningful', () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it('escapes strings and keys exactly like JSON', () => {
    expect(canonicalJson({ 'quo"te': 'é\n' })).toBe('{"quo\\"te":"é\\n"}');
  });

  it('compares keys by code unit, not locale', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3 })).toBe('{"B":2,"a":3,"b":1}');
  });
});

describe('requestHash', () => {
  const base = { type: 'order.created', data: { id: '1', total: 10 } };

  it('is a 32-byte SHA-256', () => {
    expect(requestHash(base)).toHaveLength(32);
  });

  it('ignores key order inside data', () => {
    expect(requestHash({ ...base, data: { total: 10, id: '1' } }).equals(requestHash(base))).toBe(
      true,
    );
  });

  it('treats equivalent occurred_at spellings of one instant as equal', () => {
    const a = requestHash({ ...base, occurred_at: '2026-12-06T10:15:30Z' });
    const b = requestHash({ ...base, occurred_at: '2026-12-06T10:15:30.000Z' });
    const c = requestHash({ ...base, occurred_at: '2026-12-06T15:45:30+05:30' });
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(true);
  });

  it.each([
    ['type', { ...base, type: 'order.updated' }],
    ['a data value', { ...base, data: { id: '1', total: 11 } }],
    ['an extra data field', { ...base, data: { ...base.data, note: 'x' } }],
    ['occurred_at present vs absent', { ...base, occurred_at: '2026-12-06T10:15:30Z' }],
  ])('changes when %s changes', (_label, other) => {
    expect(requestHash(other).equals(requestHash(base))).toBe(false);
  });
});

describe('parseIdempotencyKey', () => {
  it.each(['order-8812-created', 'a', 'x'.repeat(255), '550e8400-e29b-41d4-a716-446655440000'])(
    'accepts %j',
    (key) => {
      expect(parseIdempotencyKey(key)).toBe(key);
    },
  );

  it('returns undefined when the header is absent', () => {
    expect(parseIdempotencyKey(undefined)).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['too long', 'x'.repeat(256)],
    ['spaces', 'has space'],
    ['non-ASCII', 'clé'],
    ['sent twice', ['a', 'b']],
  ])('rejects %s with validation_failed on the header', (_label, header) => {
    expect(() => parseIdempotencyKey(header)).toThrow(ApiError);
    try {
      parseIdempotencyKey(header);
    } catch (error) {
      expect((error as ApiError).fieldErrors?.[0]?.path).toBe('headers.idempotency-key');
    }
  });
});
