import { Body, Controller, Headers, HttpCode, Inject, Module, Post, Res } from '@nestjs/common';
import {
  type IngestEventRequest,
  ingestEventRequestSchema,
  type IngestEventResponse,
} from '@outbox/contracts';
import type { FastifyReply } from 'fastify';

import type { AuthContext } from '../auth/api-key-auth.service.js';
import { Auth, RequireScopes } from '../auth/auth.decorators.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { EventsService } from './events.service.js';
import { parseIdempotencyKey } from './idempotency.js';

@Controller('v1/events')
export class EventsController {
  constructor(@Inject(EventsService) private readonly events: EventsService) {}

  /**
   * Accepts an event for asynchronous delivery (design §13.3): 202 when
   * created; 200 with `Idempotent-Replayed: true` and the original body when an
   * earlier request with the same Idempotency-Key already created it.
   */
  @Post()
  @HttpCode(202)
  @RequireScopes('events:write')
  async ingest(
    @Auth() auth: AuthContext,
    @Body(new ZodValidationPipe(ingestEventRequestSchema)) body: IngestEventRequest,
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<IngestEventResponse> {
    const idempotencyKey = parseIdempotencyKey(idempotencyKeyHeader);
    const { accepted, replayed } = await this.events.ingest(auth, body, idempotencyKey);
    void reply.header('location', `/v1/events/${accepted.id}`);
    if (replayed) void reply.status(200).header('idempotent-replayed', 'true');
    return accepted;
  }
}

/** Mounted by the api role only. */
@Module({ controllers: [EventsController], providers: [EventsService] })
export class EventsModule {}
