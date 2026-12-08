import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';

import { ApiError, type FieldError } from './errors.js';

/**
 * Validates a request part against a schema from @outbox/contracts and turns
 * failures into a validation_failed problem with one entry per field (plan
 * decision M1-D3: a few lines instead of the nestjs-zod dependency). Zod's
 * messages describe the rule, never echo the input.
 */
export class ZodValidationPipe<Schema extends z.ZodType> implements PipeTransform<
  unknown,
  z.output<Schema>
> {
  constructor(private readonly schema: Schema) {}

  transform(value: unknown): z.output<Schema> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw new ApiError(
      'validation_failed',
      'The request body failed validation; see errors for each field.',
      result.error.issues.flatMap(toFieldErrors),
    );
  }
}

function toFieldErrors(issue: z.core.$ZodIssue): FieldError[] {
  const base = issue.path.map(String).join('.');
  // An unknown field reports one entry per offending key, at that key's path.
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      path: base === '' ? key : `${base}.${key}`,
      message: 'unknown field',
    }));
  }
  return [{ path: base, message: issue.message }];
}
