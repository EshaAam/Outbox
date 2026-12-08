import { Inject, Injectable } from '@nestjs/common';
import {
  encodeTypeId,
  type EventDetail,
  type EventSummary,
  ID_PREFIX,
  type IngestEventRequest,
  type IngestEventResponse,
  type ListEventsQuery,
  type ListEventsResponse,
  uuidFromTypeId,
} from '@outbox/contracts';
import {
  type EventRow,
  findEventByIdempotencyKey,
  getEvent,
  ingestEvent,
  listEvents,
} from '@outbox/db';
import type pg from 'pg';

import type { AuthContext } from '../auth/api-key-auth.service.js';
import { PG_POOL } from '../database/database.module.js';
import { ApiError } from '../http/errors.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { serializeEventData } from './event-data.js';
import { requestHash } from './idempotency.js';

export interface IngestOutcome {
  readonly accepted: IngestEventResponse;
  /** True when an earlier request with the same Idempotency-Key already created the event. */
  readonly replayed: boolean;
}

@Injectable()
export class EventsService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /**
   * Stores the event and its outbox message atomically (design §9.1). The
   * organization and API key come from the credential, never the body.
   *
   * With an Idempotency-Key (design §11.3): a retry of the same request gets
   * the original event back instead of a duplicate; the same key with a
   * different request is refused. Keys are scoped per organization.
   */
  async ingest(
    auth: AuthContext,
    request: IngestEventRequest,
    idempotencyKey?: string,
  ): Promise<IngestOutcome> {
    const data = serializeEventData(request.data);
    const hash = idempotencyKey === undefined ? null : requestHash(request);
    const result = await ingestEvent(this.pool, {
      organizationId: auth.organizationId,
      apiKeyId: auth.apiKeyId,
      eventType: request.type,
      payloadJson: data.json,
      payloadBytes: data.bytes,
      occurredAt: request.occurred_at === undefined ? null : new Date(request.occurred_at),
      idempotencyKey: idempotencyKey ?? null,
      requestHash: hash,
    });
    if (result.created) {
      return { accepted: toResponse(result.id, request.type, result.createdAt), replayed: false };
    }

    // Only a keyed request can conflict.
    if (idempotencyKey === undefined || hash === null) {
      throw new Error('event insert conflicted without an idempotency key');
    }
    const existing = await findEventByIdempotencyKey(
      this.pool,
      auth.organizationId,
      idempotencyKey,
    );
    // Practically unreachable: the key's event would have to be deleted between
    // the two statements. A 500 is right; the client's retry then succeeds.
    if (existing === undefined) throw new Error('idempotency conflict, but no event holds the key');
    if (!existing.requestHash.equals(hash)) {
      throw new ApiError(
        'idempotency_key_reused',
        'This Idempotency-Key was already used for a different request.',
      );
    }
    return {
      accepted: toResponse(existing.id, existing.eventType, existing.createdAt),
      replayed: true,
    };
  }

  /** Newest first, within the caller's organization only. */
  async list(auth: AuthContext, query: ListEventsQuery): Promise<ListEventsResponse> {
    // One extra row tells us whether another page exists without a count query.
    const rows = await listEvents(this.pool, {
      organizationId: auth.organizationId,
      limit: query.limit + 1,
      ...(query.cursor === undefined ? {} : { after: decodeCursor(query.cursor) }),
      ...(query.type === undefined ? {} : { eventType: query.type }),
      ...(query.created_after === undefined ? {} : { createdFrom: new Date(query.created_after) }),
      ...(query.created_before === undefined
        ? {}
        : { createdBefore: new Date(query.created_before) }),
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      data: page.map(toSummary),
      next_cursor:
        rows.length > query.limit && last !== undefined ? encodeCursor(last.position) : null,
    };
  }

  /**
   * One event with its data. A malformed ID, another prefix, another
   * organization's event and a missing event all give the same 404 (M1-D7).
   */
  async get(auth: AuthContext, publicId: string): Promise<EventDetail> {
    const id = uuidFromTypeId(ID_PREFIX.event, publicId);
    const event = id === undefined ? undefined : await getEvent(this.pool, auth.organizationId, id);
    if (event === undefined) throw new ApiError('not_found');
    return { ...toSummary(event), data: event.payload };
  }
}

function toSummary(row: EventRow): EventSummary {
  return {
    id: encodeTypeId(ID_PREFIX.event, row.id),
    type: row.eventType,
    idempotency_key: row.idempotencyKey,
    occurred_at: row.occurredAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

function toResponse(id: string, type: string, createdAt: Date): IngestEventResponse {
  return {
    id: encodeTypeId(ID_PREFIX.event, id),
    type,
    created_at: createdAt.toISOString(),
    status: 'accepted',
  };
}
