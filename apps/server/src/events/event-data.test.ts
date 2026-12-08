import { MAX_EVENT_DATA_BYTES } from '@outbox/contracts';
import { describe, expect, it } from 'vitest';

import { ApiError } from '../http/errors.js';
import { jsonDepth, serializeEventData } from './event-data.js';

/** An object nested `depth` levels deep: depth 1 is {}. */
function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 1; i < depth; i++) value = { child: value };
  return value;
}

function thrownBy(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected an ApiError');
}

describe('jsonDepth', () => {
  it.each([
    [0, 'a scalar', 'text'],
    [0, 'null', null],
    [1, 'an empty object', {}],
    [1, 'a flat object', { a: 1, b: 'x' }],
    [2, 'an array inside an object', { list: [1, 2] }],
    [3, 'mixed nesting', { a: [{ b: 1 }] }],
  ])('is %i for %s', (expected, _label, value) => {
    expect(jsonDepth(value)).toBe(expected);
  });

  it('handles 100,000 levels without overflowing the stack', () => {
    expect(jsonDepth(nested(100_000))).toBe(100_000);
  });
});

describe('serializeEventData', () => {
  it('returns the stored JSON and its UTF-8 byte length', () => {
    expect(serializeEventData({ city: 'Zürich' })).toEqual({
      json: '{"city":"Zürich"}',
      bytes: 18, // ü is 2 bytes in UTF-8
    });
  });

  it('accepts 32 levels and rejects 33 with a field error on data', () => {
    expect(() => serializeEventData(nested(32))).not.toThrow();

    const error = thrownBy(() => serializeEventData(nested(33)));
    expect(error.code).toBe('validation_failed');
    expect(error.fieldErrors).toEqual([
      { path: 'data', message: 'must not nest deeper than 32 levels' },
    ]);
  });

  it('accepts exactly the size limit and rejects one byte more', () => {
    // {"x":"…"} is 8 bytes of envelope around the string.
    const atLimit = { x: 'a'.repeat(MAX_EVENT_DATA_BYTES - 8) };
    expect(serializeEventData(atLimit).bytes).toBe(MAX_EVENT_DATA_BYTES);

    const error = thrownBy(() => serializeEventData({ x: 'a'.repeat(MAX_EVENT_DATA_BYTES - 7) }));
    expect(error.code).toBe('payload_too_large');
  });

  it('measures the re-serialized size, which can exceed the raw request', () => {
    // "1e20" is 4 bytes in the request but serializes to 21 ("100000000000000000000").
    const raw = `{"n":[${Array.from({ length: 13_000 }, () => '1e20').join(',')}]}`;
    expect(Buffer.byteLength(raw)).toBeLessThan(MAX_EVENT_DATA_BYTES / 3);

    const error = thrownBy(() => serializeEventData(JSON.parse(raw) as Record<string, unknown>));
    expect(error.code).toBe('payload_too_large');
  });
});
