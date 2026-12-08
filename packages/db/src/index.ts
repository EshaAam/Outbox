import { PrismaPg } from '@prisma/adapter-pg';
import type pg from 'pg';

import { PrismaClient } from './generated/prisma/client.js';

export { Prisma, PrismaClient } from './generated/prisma/client.js';
export type { Organization } from './generated/prisma/client.js';

/**
 * The only way to get a Prisma client in Outbox.
 *
 * It requires the caller's pool, so a process never opens a second,
 * independently sized pool (ADR-0002): Prisma's queries borrow connections from
 * the same `pg.Pool` as the hand-written SQL. The caller owns the pool:
 * `prisma.$disconnect()` leaves it open, and only the pool's owner (the server's
 * DatabaseModule) calls `pool.end()`.
 */
export function createPrismaClient(pool: pg.Pool): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg(pool, { disposeExternalPool: false }),
  });
}

export {
  type ExistingKeyedEvent,
  findEventByIdempotencyKey,
  ingestEvent,
  type IngestEventHooks,
  type IngestEventInput,
  type IngestEventResult,
} from './sql/ingest-event.js';

export {
  type EventPosition,
  type EventRow,
  type EventWithPayload,
  getEvent,
  listEvents,
  type ListEventsInput,
} from './sql/read-events.js';
