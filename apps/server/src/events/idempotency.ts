import { createHash } from 'node:crypto';

import type { IngestEventRequest } from '@outbox/contracts';

import { ApiError } from '../http/errors.js';

// Visible ASCII only (no spaces or control characters): safe to store, compare
// and show in a dashboard. Keys are opaque to Outbox; producers often use an
// order ID or a UUID.
const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,255}$/;

/** The Idempotency-Key header, validated; undefined when absent. */
export function parseIdempotencyKey(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (typeof header === 'string' && IDEMPOTENCY_KEY.test(header)) return header;
  throw new ApiError('validation_failed', undefined, [
    {
      path: 'headers.idempotency-key',
      message: 'must be 1-255 visible ASCII characters, sent once',
    },
  ]);
}

/**
 * JSON with object keys sorted at every level and no whitespace, so two
 * requests that mean the same thing serialize identically regardless of key
 * order or formatting. Array order is kept: it is meaningful.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 of the canonical request (design §9.1). Stored with the event, so a
 * retry can be told apart from a different request that reuses the key.
 * occurred_at is normalized first: "…30Z" and "…30.000Z" are the same instant.
 */
export function requestHash(request: IngestEventRequest): Buffer {
  const canonical = canonicalJson({
    type: request.type,
    data: request.data,
    occurred_at:
      request.occurred_at === undefined ? null : new Date(request.occurred_at).toISOString(),
  });
  return createHash('sha256').update(canonical).digest();
}
