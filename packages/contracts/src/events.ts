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

/**
 * `GET /v1/events` query (design §13.1–13.2). Keyset pagination, newest first.
 * created_after is inclusive and created_before exclusive, so adjacent windows
 * never double-count or skip an event.
 */
export const listEventsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(200).optional(),
  type: z.string().max(200).regex(EVENT_TYPE_PATTERN, 'must be a valid event type').optional(),
  created_after: z.iso.datetime({ offset: true }).optional(),
  created_before: z.iso.datetime({ offset: true }).optional(),
});
export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;

/** An event in a list. Omits `data`: a page of 100 events could otherwise be ~25 MB. */
export interface EventSummary {
  readonly id: string;
  readonly type: string;
  readonly idempotency_key: string | null;
  readonly occurred_at: string | null;
  readonly created_at: string;
}

export interface ListEventsResponse {
  readonly data: readonly EventSummary[];
  /** Pass as `cursor` for the next (older) page; null on the last page. */
  readonly next_cursor: string | null;
}

/** `GET /v1/events/{id}`: the summary plus the producer's `data`. */
export interface EventDetail extends EventSummary {
  readonly data: Record<string, unknown>;
}
