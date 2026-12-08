import type pg from 'pg';

/**
 * A position in the (created_at DESC, id DESC) order. The timestamp is
 * Postgres's exact microseconds since the epoch, as a decimal string: a
 * JavaScript Date has only milliseconds, so a cursor built from one would skip
 * or repeat events created within the same millisecond.
 */
export interface EventPosition {
  readonly createdAtMicros: string;
  readonly id: string;
}

export interface EventRow {
  readonly id: string;
  readonly eventType: string;
  readonly idempotencyKey: string | null;
  readonly occurredAt: Date | null;
  readonly createdAt: Date;
  readonly position: EventPosition;
}

export interface EventWithPayload extends EventRow {
  readonly payload: Record<string, unknown>;
}

export interface ListEventsInput {
  readonly organizationId: string;
  readonly limit: number;
  /** Return events strictly after this position (older ones). */
  readonly after?: EventPosition;
  readonly eventType?: string;
  /** Inclusive lower bound on created_at. */
  readonly createdFrom?: Date;
  /** Exclusive upper bound on created_at. */
  readonly createdBefore?: Date;
}

interface RawRow {
  id: string;
  event_type: string;
  idempotency_key: string | null;
  occurred_at: Date | null;
  created_at: Date;
  created_at_micros: string;
}

// extract(epoch) is numeric with microsecond precision, so the cast is exact.
const COLUMNS = `id::text, event_type, idempotency_key, occurred_at, created_at,
  (extract(epoch FROM created_at) * 1000000)::bigint::text AS created_at_micros`;

function toRow(raw: RawRow): EventRow {
  return {
    id: raw.id,
    eventType: raw.event_type,
    idempotencyKey: raw.idempotency_key,
    occurredAt: raw.occurred_at,
    createdAt: raw.created_at,
    position: { createdAtMicros: raw.created_at_micros, id: raw.id },
  };
}

/**
 * Keyset pagination, newest first, always within one organization. The row
 * comparison (created_at, id) < (cursor) is answered by the
 * (organization_id, created_at DESC, id DESC) index, so a deep page costs the
 * same as the first.
 */
export async function listEvents(pool: pg.Pool, input: ListEventsInput): Promise<EventRow[]> {
  const { rows } = await pool.query<RawRow>(
    `SELECT ${COLUMNS}
     FROM events
     WHERE organization_id = $1
       AND ($2::text IS NULL OR event_type = $2)
       AND ($3::timestamptz IS NULL OR created_at >= $3)
       AND ($4::timestamptz IS NULL OR created_at < $4)
       -- bigint × interval goes through float8, exact for integers below 2^53
       -- microseconds (until the year ~2255).
       AND ($5::bigint IS NULL
            OR (created_at, id) < (timestamptz 'epoch' + $5::bigint * interval '1 microsecond',
                                   $6::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $7`,
    [
      input.organizationId,
      input.eventType ?? null,
      input.createdFrom ?? null,
      input.createdBefore ?? null,
      input.after?.createdAtMicros ?? null,
      input.after?.id ?? null,
      input.limit,
    ],
  );
  return rows.map(toRow);
}

/** One event with its payload, or undefined if it doesn't exist in this organization. */
export async function getEvent(
  pool: pg.Pool,
  organizationId: string,
  id: string,
): Promise<EventWithPayload | undefined> {
  const { rows } = await pool.query<RawRow & { payload: Record<string, unknown> }>(
    `SELECT ${COLUMNS}, payload FROM events WHERE organization_id = $1 AND id = $2`,
    [organizationId, id],
  );
  const raw = rows[0];
  return raw === undefined ? undefined : { ...toRow(raw), payload: raw.payload };
}
