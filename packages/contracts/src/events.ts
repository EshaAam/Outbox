import { z } from 'zod';

/** Lowercase dot-separated segments, at most 5 (design §7.3). Mirrors the DB CHECK. */
export const EVENT_TYPE_PATTERN = /^[a-z0-9_]+(\.[a-z0-9_]+){0,4}$/;

/** Largest accepted `data`, as serialized UTF-8 JSON (design §12.6). */
export const MAX_EVENT_DATA_BYTES = 256 * 1024;

/** Deepest accepted nesting of objects and arrays inside `data`. */
export const MAX_EVENT_DATA_DEPTH = 32;

/**
 * `POST /v1/events` body. Strict: an unknown field is a 400, which catches
 * typos such as `payload` for `data` instead of silently dropping them.
 */
export const ingestEventRequestSchema = z.strictObject({
  type: z
    .string()
    .max(200)
    .regex(EVENT_TYPE_PATTERN, 'must be lowercase dot-separated segments, e.g. order.created'),
  // A JSON object (not an array or scalar), mirroring the DB CHECK.
  data: z.record(z.string(), z.unknown(), { error: 'must be a JSON object' }),
  occurred_at: z.iso.datetime({ offset: true }).optional(),
});
export type IngestEventRequest = z.infer<typeof ingestEventRequestSchema>;

/** `202 Accepted` body of `POST /v1/events` (design §13.3). */
export interface IngestEventResponse {
  readonly id: string;
  readonly type: string;
  readonly created_at: string;
  readonly status: 'accepted';
}
