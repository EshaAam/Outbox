import type pg from 'pg';

import { withTransaction } from './transaction.js';

export interface IngestEventInput {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly eventType: string;
  /** The producer's `data`, already serialized as JSON. */
  readonly payloadJson: string;
  readonly payloadBytes: number;
  readonly occurredAt: Date | null;
  readonly idempotencyKey: string | null;
  readonly requestHash: Buffer | null;
}

export type IngestEventResult =
  | { readonly created: true; readonly id: string; readonly createdAt: Date }
  /** The idempotency key already exists in this organization; nothing was written. */
  | { readonly created: false };

export interface IngestEventHooks {
  /**
   * Test seam for the atomicity test: runs inside the transaction, after the
   * event insert and before the outbox insert. (The general failpoint
   * registry arrives with crash testing in M4.)
   */
  readonly afterEventInsert?: () => Promise<void>;
}

export interface ExistingKeyedEvent {
  readonly id: string;
  readonly eventType: string;
  readonly createdAt: Date;
  readonly requestHash: Buffer;
}

/**
 * The event that already owns an idempotency key in this organization, read
 * after ingestEvent() reported a conflict (design §9.1). The conflicting
 * insert waited for the first transaction to commit, so under READ COMMITTED
 * this new statement sees the committed row.
 */
export async function findEventByIdempotencyKey(
  pool: pg.Pool,
  organizationId: string,
  idempotencyKey: string,
): Promise<ExistingKeyedEvent | undefined> {
  const { rows } = await pool.query<{
    id: string;
    event_type: string;
    created_at: Date;
    request_hash: Buffer;
  }>(
    `SELECT id::text, event_type, created_at, request_hash
     FROM events
     WHERE organization_id = $1 AND idempotency_key = $2`,
    [organizationId, idempotencyKey],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id,
        eventType: row.event_type,
        createdAt: row.created_at,
        requestHash: row.request_hash,
      };
}

/**
 * The ingestion transaction (design §9.1): the event and its outbox message
 * commit together or not at all, so no event can exist without being
 * announced to the relay. That removes the dual-write problem at ingestion.
 *
 * Concurrency: two requests with the same idempotency key both try the insert;
 * the unique index makes the second wait for the first to commit and then
 * conflict (DO NOTHING), with no application-level locking.
 */
export async function ingestEvent(
  pool: pg.Pool,
  input: IngestEventInput,
  hooks: IngestEventHooks = {},
): Promise<IngestEventResult> {
  return withTransaction(pool, async (client) => {
    const inserted = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO events (organization_id, api_key_id, event_type, payload, payload_bytes,
                           occurred_at, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
       ON CONFLICT (organization_id, idempotency_key) DO NOTHING
       RETURNING id::text, created_at`,
      [
        input.organizationId,
        input.apiKeyId,
        input.eventType,
        input.payloadJson,
        input.payloadBytes,
        input.occurredAt,
        input.idempotencyKey,
        input.requestHash,
      ],
    );
    const event = inserted.rows[0];
    // Conflict: nothing was inserted, so committing the empty transaction is harmless.
    if (event === undefined) return { created: false } as const;

    await hooks.afterEventInsert?.();

    await client.query(
      `INSERT INTO outbox_messages (kind, organization_id, aggregate_id)
       VALUES ('event.created', $1, $2)`,
      [input.organizationId, event.id],
    );
    return { created: true, id: event.id, createdAt: event.created_at } as const;
  });
}
