import { ingestEventRequestSchema } from '@outbox/contracts';
import { describe, expect, it } from 'vitest';

import { ApiError } from './errors.js';
import { ZodValidationPipe } from './zod-validation.pipe.js';

const pipe = new ZodValidationPipe(ingestEventRequestSchema);

function failure(value: unknown): ApiError {
  try {
    pipe.transform(value);
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected validation to fail');
}

describe('ZodValidationPipe', () => {
  it('returns the parsed value when valid', () => {
    expect(pipe.transform({ type: 'a.b', data: {} })).toEqual({ type: 'a.b', data: {} });
  });

  it('reports every invalid field with its path', () => {
    const error = failure({ type: 'Bad', data: [] });
    expect(error.code).toBe('validation_failed');
    expect(error.fieldErrors?.map((field) => field.path).sort()).toEqual(['data', 'type']);
  });

  it('reports each unknown field at its own path', () => {
    const error = failure({ type: 'a.b', data: {}, payload: {}, extra: 1 });
    expect(error.fieldErrors).toEqual([
      { path: 'payload', message: 'unknown field' },
      { path: 'extra', message: 'unknown field' },
    ]);
  });

  it('reports a missing body at the root', () => {
    const errors = failure(undefined).fieldErrors;
    expect(errors).toHaveLength(1);
    expect(errors?.[0]?.path).toBe('');
    expect(errors?.[0]?.message).toBeTypeOf('string');
  });

  it('never echoes the submitted values in messages', () => {
    const secret = 'Secret-Value-123';
    const error = failure({ type: secret, data: secret, occurred_at: secret });
    expect(JSON.stringify(error.fieldErrors)).not.toContain(secret);
  });
});
