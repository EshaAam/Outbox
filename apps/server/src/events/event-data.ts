import { MAX_EVENT_DATA_BYTES, MAX_EVENT_DATA_DEPTH } from '@outbox/contracts';

import { ApiError } from '../http/errors.js';

/**
 * Nesting depth of objects and arrays; a scalar is 0 and `{}` is 1. Iterative,
 * so a hostile, deeply nested body can't overflow the stack before it is
 * rejected (JSON.stringify, which runs later, is recursive).
 */
export function jsonDepth(value: unknown): number {
  let deepest = 0;
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if (typeof item.value !== 'object' || item.value === null) continue;
    const depth = item.depth + 1;
    if (depth > deepest) deepest = depth;
    for (const child of Object.values(item.value)) stack.push({ value: child, depth });
  }
  return deepest;
}

export interface SerializedEventData {
  readonly json: string;
  readonly bytes: number;
}

/**
 * Checks `data` against the payload rules and serializes it exactly as it will
 * be stored. Size is measured on this serialization, not on the request body:
 * re-serializing can grow a value (e.g. `1e5` becomes `100000`).
 */
export function serializeEventData(data: Record<string, unknown>): SerializedEventData {
  if (jsonDepth(data) > MAX_EVENT_DATA_DEPTH) {
    throw new ApiError('validation_failed', undefined, [
      { path: 'data', message: `must not nest deeper than ${String(MAX_EVENT_DATA_DEPTH)} levels` },
    ]);
  }
  const json = JSON.stringify(data);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_EVENT_DATA_BYTES) {
    throw new ApiError(
      'payload_too_large',
      `data is ${String(bytes)} bytes as JSON; the limit is ${String(MAX_EVENT_DATA_BYTES)}`,
    );
  }
  return { json, bytes };
}
