import { describe, expect, it } from 'vitest';

import { ingestEventRequestSchema } from './events.js';

const VALID = { type: 'order.created', data: { order_id: '8812' } };

function issuePaths(input: unknown): string[] {
  const result = ingestEventRequestSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('ingestEventRequestSchema', () => {
  it('accepts the design example, with and without occurred_at', () => {
    expect(ingestEventRequestSchema.safeParse(VALID).success).toBe(true);
    expect(
      ingestEventRequestSchema.safeParse({ ...VALID, occurred_at: '2026-12-06T10:15:30Z' }).success,
    ).toBe(true);
    expect(
      ingestEventRequestSchema.safeParse({ ...VALID, occurred_at: '2026-12-06T10:15:30+05:30' })
        .success,
    ).toBe(true);
  });

  it.each([
    ['uppercase', 'Order.Created'],
    ['six segments', 'a.b.c.d.e.f'],
    ['hyphen', 'order-created'],
    ['empty', ''],
    ['too long', `a${'.b'.repeat(2)}${'c'.repeat(200)}`],
  ])('rejects type (%s)', (_label, type) => {
    expect(issuePaths({ ...VALID, type })).toEqual(['type']);
  });

  it.each([
    ['an array', [1, 2]],
    ['a string', 'text'],
    ['null', null],
    ['missing', undefined],
  ])('rejects data that is %s', (_label, data) => {
    expect(issuePaths({ ...VALID, data })).toEqual(['data']);
  });

  it('explains a non-object data in plain words', () => {
    const result = ingestEventRequestSchema.safeParse({ ...VALID, data: [1] });
    expect(result.success ? [] : result.error.issues.map((issue) => issue.message)).toEqual([
      'must be a JSON object',
    ]);
  });

  it.each(['yesterday', '2026-12-06', '2026-12-06T10:15:30'])(
    'rejects occurred_at %j (needs a full timestamp with offset)',
    (occurredAt) => {
      expect(issuePaths({ ...VALID, occurred_at: occurredAt })).toEqual(['occurred_at']);
    },
  );

  it('rejects unknown fields, catching typos like "payload"', () => {
    expect(issuePaths({ ...VALID, payload: {} })).toEqual(['']);
  });
});
