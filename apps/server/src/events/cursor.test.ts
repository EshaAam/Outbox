import { describe, expect, it } from 'vitest';

import { ApiError } from '../http/errors.js';
import { decodeCursor, encodeCursor } from './cursor.js';

const POSITION = {
  createdAtMicros: '1796724000123999',
  id: '01a2526c-5e16-7a8b-8bb5-81d06eb6646c',
};

describe('cursor', () => {
  it('round-trips a position, keeping microsecond precision', () => {
    expect(decodeCursor(encodeCursor(POSITION))).toEqual(POSITION);
  });

  it('is URL-safe', () => {
    expect(encodeCursor(POSITION)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

  it.each([
    ['not base64 JSON', 'garbage!!'],
    ['an empty object', b64({})],
    ['a non-numeric timestamp', b64({ t: 'yesterday', i: POSITION.id })],
    ['a numeric (not string) timestamp', b64({ t: 1796724000123999, i: POSITION.id })],
    ['a non-UUID id', b64({ t: POSITION.createdAtMicros, i: 'evt_123' })],
    ['an array', b64([POSITION.createdAtMicros, POSITION.id])],
  ])('rejects %s with invalid_cursor', (_label, cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(ApiError);
    try {
      decodeCursor(cursor);
    } catch (error) {
      expect((error as ApiError).code).toBe('invalid_cursor');
    }
  });
});
