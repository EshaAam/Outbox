import { Inject, Injectable } from '@nestjs/common';
import {
  encodeTypeId,
  ID_PREFIX,
  type IngestEventRequest,
  type IngestEventResponse,
} from '@outbox/contracts';
import { findEventByIdempotencyKey, ingestEvent } from '@outbox/db';
import type pg from 'pg';

import type { AuthContext } from '../auth/api-key-auth.service.js';
import { PG_POOL } from '../database/database.module.js';
import { ApiError } from '../http/errors.js';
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
}

function toResponse(id: string, type: string, createdAt: Date): IngestEventResponse {
  return {
    id: encodeTypeId(ID_PREFIX.event, id),
    type,
    created_at: createdAt.toISOString(),
    status: 'accepted',
  };
}
