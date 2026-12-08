import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createOrgWithKey, type OrgWithKey } from '../testing/fixtures.js';
import { findEventByIdempotencyKey, ingestEvent, type IngestEventInput } from './ingest-event.js';

describe('ingestEvent (PostgreSQL 17)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 10 });
  });
  afterAll(async () => {
    await pool.end();
  });

  function input(org: OrgWithKey, overrides: Partial<IngestEventInput> = {}): IngestEventInput {
    const payloadJson = JSON.stringify({ order_id: '8812' });
    return {
      organizationId: org.organizationId,
      apiKeyId: org.apiKeyId,
      eventType: 'order.created',
      payloadJson,
      payloadBytes: Buffer.byteLength(payloadJson),
      occurredAt: null,
      idempotencyKey: null,
      requestHash: null,
      ...overrides,
    };
  }

  async function rowCounts(organizationId: string): Promise<{ events: number; outbox: number }> {
    const { rows } = await pool.query<{ events: string; outbox: string }>(
      `SELECT (SELECT count(*) FROM events WHERE organization_id = $1) AS events,
              (SELECT count(*) FROM outbox_messages WHERE organization_id = $1) AS outbox`,
      [organizationId],
    );
    return { events: Number(rows[0]?.events), outbox: Number(rows[0]?.outbox) };
  }

  it('writes the event and its outbox row in one transaction (same xmin)', async () => {
    const org = await createOrgWithKey(pool);

    const result = await ingestEvent(pool, input(org));

    expect(result.created).toBe(true);
    if (!result.created) return;
    // xmin is the ID of the transaction that wrote a row. Equal xmin on both
    // rows means they were committed by the same transaction.
    const { rows } = await pool.query<{ event_xmin: string; outbox_xmin: string; kind: string }>(
      `SELECT e.xmin::text AS event_xmin, o.xmin::text AS outbox_xmin, o.kind
       FROM events e JOIN outbox_messages o
         ON o.organization_id = e.organization_id AND o.aggregate_id = e.id
       WHERE e.id = $1`,
      [result.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event_xmin).toBe(rows[0]?.outbox_xmin);
    expect(rows[0]?.kind).toBe('event.created');
    expect(await rowCounts(org.organizationId)).toEqual({ events: 1, outbox: 1 });
  });

  it('stores the payload as given', async () => {
    const org = await createOrgWithKey(pool);
    const payloadJson = JSON.stringify({ nested: { list: [1, 'two', null] }, unicode: 'é' });

    const result = await ingestEvent(
      pool,
      input(org, { payloadJson, payloadBytes: Buffer.byteLength(payloadJson) }),
    );

    if (!result.created) throw new Error('expected created');
    const { rows } = await pool.query<{ payload: unknown }>(
      'SELECT payload FROM events WHERE id = $1',
      [result.id],
    );
    expect(rows[0]?.payload).toEqual(JSON.parse(payloadJson));
  });

  it('leaves neither row behind when it fails between the two inserts', async () => {
    const org = await createOrgWithKey(pool);

    await expect(
      ingestEvent(pool, input(org), {
        afterEventInsert: () => Promise.reject(new Error('injected fault')),
      }),
    ).rejects.toThrow('injected fault');

    expect(await rowCounts(org.organizationId)).toEqual({ events: 0, outbox: 0 });
  });

  it('leaves neither row behind when its database session is killed mid-transaction', async () => {
    const org = await createOrgWithKey(pool);
    const killer = new pg.Client({ connectionString: inject('pg17Url') });
    await killer.connect();

    try {
      await expect(
        ingestEvent(pool, input(org), {
          // Terminate this transaction's own backend from another session,
          // the closest a test gets to the process dying between the inserts.
          afterEventInsert: async () => {
            await killer.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
               WHERE state = 'idle in transaction' AND datname = current_database()
                 AND query LIKE 'INSERT INTO events%'`,
            );
          },
        }),
      ).rejects.toThrow();
    } finally {
      await killer.end();
    }

    expect(await rowCounts(org.organizationId)).toEqual({ events: 0, outbox: 0 });
    // The pool recovers: the broken connection was discarded.
    await expect(ingestEvent(pool, input(org))).resolves.toMatchObject({ created: true });
  });

  it('reports a repeated idempotency key without writing anything', async () => {
    const org = await createOrgWithKey(pool);
    const keyed = input(org, { idempotencyKey: 'order-1', requestHash: randomBytes(32) });

    expect((await ingestEvent(pool, keyed)).created).toBe(true);
    expect(await ingestEvent(pool, keyed)).toEqual({ created: false });
    expect(await rowCounts(org.organizationId)).toEqual({ events: 1, outbox: 1 });
  });

  it('creates exactly one event when 20 requests race with the same key', async () => {
    const org = await createOrgWithKey(pool);
    const keyed = input(org, { idempotencyKey: 'race', requestHash: randomBytes(32) });

    const results = await Promise.all(Array.from({ length: 20 }, () => ingestEvent(pool, keyed)));

    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await rowCounts(org.organizationId)).toEqual({ events: 1, outbox: 1 });
  });
});

describe('findEventByIdempotencyKey (PostgreSQL 17)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 2 });
  });
  afterAll(async () => {
    await pool.end();
  });

  it("finds the key's event within its organization only", async () => {
    const orgA = await createOrgWithKey(pool);
    const orgB = await createOrgWithKey(pool);
    const hash = randomBytes(32);
    const payloadJson = '{"a":1}';
    const created = await ingestEvent(pool, {
      organizationId: orgA.organizationId,
      apiKeyId: orgA.apiKeyId,
      eventType: 'order.created',
      payloadJson,
      payloadBytes: Buffer.byteLength(payloadJson),
      occurredAt: null,
      idempotencyKey: 'lookup-1',
      requestHash: hash,
    });
    if (!created.created) throw new Error('expected created');

    const found = await findEventByIdempotencyKey(pool, orgA.organizationId, 'lookup-1');
    expect(found).toEqual({
      id: created.id,
      eventType: 'order.created',
      createdAt: created.createdAt,
      requestHash: hash,
    });
    expect(await findEventByIdempotencyKey(pool, orgB.organizationId, 'lookup-1')).toBeUndefined();
    expect(await findEventByIdempotencyKey(pool, orgA.organizationId, 'other')).toBeUndefined();
  });
});
