import { Inject, Injectable } from '@nestjs/common';
import {
  encodeTypeId,
  ID_PREFIX,
  type IngestEventRequest,
  type IngestEventResponse,
} from '@outbox/contracts';
import { ingestEvent } from '@outbox/db';
import type pg from 'pg';

import type { AuthContext } from '../auth/api-key-auth.service.js';
import { PG_POOL } from '../database/database.module.js';
import { serializeEventData } from './event-data.js';

@Injectable()
export class EventsService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /**
   * Stores the event and its outbox message atomically (design §9.1). The
   * organization and API key come from the credential, never the body.
   */
  async ingest(auth: AuthContext, request: IngestEventRequest): Promise<IngestEventResponse> {
    const data = serializeEventData(request.data);
    const result = await ingestEvent(this.pool, {
      organizationId: auth.organizationId,
      apiKeyId: auth.apiKeyId,
      eventType: request.type,
      payloadJson: data.json,
      payloadBytes: data.bytes,
      occurredAt: request.occurred_at === undefined ? null : new Date(request.occurred_at),
      // Idempotency keys arrive in M1.5.
      idempotencyKey: null,
      requestHash: null,
    });
    // Without an idempotency key there is nothing to conflict with.
    if (!result.created) throw new Error('event insert conflicted without an idempotency key');

    return {
      id: encodeTypeId(ID_PREFIX.event, result.id),
      type: request.type,
      created_at: result.createdAt.toISOString(),
      status: 'accepted',
    };
  }
}
