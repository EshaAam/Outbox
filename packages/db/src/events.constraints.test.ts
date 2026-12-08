import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

/**
 * The database's own guarantees for events and outbox rows (design §7.3).
 * Inserts go through raw SQL on purpose: these rules must hold whatever code
 * (or bug) writes to the tables.
 */
describe('events and outbox_messages constraints (PostgreSQL 17)', () => {
  let pool: pg.Pool;
  const orgA = { id: '', keyId: '' };
  const orgB = { id: '', keyId: '' };

  async function createOrgWithKey(): Promise<{ id: string; keyId: string }> {
    const suffix = randomUUID().slice(0, 8);
    const { rows: org } = await pool.query<{ id: string }>(
      'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text',
      [`Org ${suffix}`, `org-${suffix}`],
    );
    const organizationId = org[0]?.id ?? '';
    const { rows: key } = await pool.query<{ id: string }>(
      `INSERT INTO api_keys (organization_id, name, lookup_prefix, key_hash, scopes)
       VALUES ($1, 'test', $2, $3, '{events:write}') RETURNING id::text`,
      [organizationId, randomBytes(6).toString('hex').slice(0, 8), randomBytes(32)],
    );
    return { id: organizationId, keyId: key[0]?.id ?? '' };
  }

  interface EventOverrides {
    organizationId?: string;
    apiKeyId?: string;
    eventType?: string;
    payload?: string;
    payloadBytes?: number;
    idempotencyKey?: string | null;
    requestHash?: Buffer | null;
  }

  async function insertEvent(overrides: EventOverrides = {}): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO events (organization_id, api_key_id, event_type, payload, payload_bytes,
                           idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING id::text`,
      [
        overrides.organizationId ?? orgA.id,
        overrides.apiKeyId ?? orgA.keyId,
        overrides.eventType ?? 'order.created',
        overrides.payload ?? '{"order_id": "1"}',
        overrides.payloadBytes ?? 17,
        overrides.idempotencyKey ?? null,
        overrides.requestHash ?? null,
      ],
    );
    return rows[0]?.id ?? '';
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 2 });
    Object.assign(orgA, await createOrgWithKey());
    Object.assign(orgB, await createOrgWithKey());
  });
  afterAll(async () => {
    await pool.end();
  });

  it('accepts a valid event and its outbox row', async () => {
    const eventId = await insertEvent();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO outbox_messages (kind, organization_id, aggregate_id)
       VALUES ('event.created', $1, $2) RETURNING id::text`,
      [orgA.id, eventId],
    );
    expect(Number(rows[0]?.id)).toBeGreaterThan(0);
  });

  it.each([
    ['uppercase', 'Order.Created'],
    ['empty segment', 'order..created'],
    ['six segments', 'a.b.c.d.e.f'],
    ['hyphen', 'order-created'],
    ['leading dot', '.order'],
  ])('rejects an invalid event type (%s)', async (_label, eventType) => {
    await expect(insertEvent({ eventType })).rejects.toMatchObject({
      code: '23514',
      constraint: 'events_event_type_check',
    });
  });

  it('accepts five segments, the maximum', async () => {
    await expect(insertEvent({ eventType: 'a.b.c.d.e' })).resolves.toBeTruthy();
  });

  it('rejects payload_bytes above 256 KiB', async () => {
    await expect(insertEvent({ payloadBytes: 262_145 })).rejects.toMatchObject({
      code: '23514',
      constraint: 'events_payload_bytes_check',
    });
  });

  it.each(['[1, 2]', '"text"', '42', 'null'])(
    'rejects a non-object payload: %s',
    async (payload) => {
      await expect(insertEvent({ payload })).rejects.toMatchObject({
        code: '23514',
        constraint: 'events_payload_object_check',
      });
    },
  );

  it('rejects an idempotency key without a 32-byte request hash', async () => {
    await expect(insertEvent({ idempotencyKey: 'no-hash' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'events_request_hash_check',
    });
  });

  it('rejects a duplicate idempotency key within one organization', async () => {
    const key = `dup-${randomUUID()}`;
    await insertEvent({ idempotencyKey: key, requestHash: randomBytes(32) });

    await expect(
      insertEvent({ idempotencyKey: key, requestHash: randomBytes(32) }),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('allows the same idempotency key in another organization', async () => {
    const key = `shared-${randomUUID()}`;
    await insertEvent({ idempotencyKey: key, requestHash: randomBytes(32) });

    await expect(
      insertEvent({
        organizationId: orgB.id,
        apiKeyId: orgB.keyId,
        idempotencyKey: key,
        requestHash: randomBytes(32),
      }),
    ).resolves.toBeTruthy();
  });

  it('allows any number of events without an idempotency key', async () => {
    await insertEvent();
    await expect(insertEvent()).resolves.toBeTruthy();
  });

  it('rejects an event whose API key belongs to another organization', async () => {
    await expect(
      insertEvent({ organizationId: orgA.id, apiKeyId: orgB.keyId }),
    ).rejects.toMatchObject({
      code: '23503',
      constraint: 'events_organization_id_api_key_id_fkey',
    });
  });

  it("rejects an outbox row pointing at another organization's event", async () => {
    const eventOfA = await insertEvent();

    await expect(
      pool.query(
        `INSERT INTO outbox_messages (kind, organization_id, aggregate_id)
         VALUES ('event.created', $1, $2)`,
        [orgB.id, eventOfA],
      ),
    ).rejects.toMatchObject({
      code: '23503',
      constraint: 'outbox_messages_organization_id_aggregate_id_fkey',
    });
  });

  it('rejects an unknown outbox kind', async () => {
    const eventId = await insertEvent();
    await expect(
      pool.query(
        `INSERT INTO outbox_messages (kind, organization_id, aggregate_id)
         VALUES ('event.deleted', $1, $2)`,
        [orgA.id, eventId],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'outbox_messages_kind_check' });
  });

  it('never lets the application choose outbox IDs (GENERATED ALWAYS)', async () => {
    const eventId = await insertEvent();
    await expect(
      pool.query(
        `INSERT INTO outbox_messages (id, kind, organization_id, aggregate_id)
         VALUES (999999, 'event.created', $1, $2)`,
        [orgA.id, eventId],
      ),
    ).rejects.toMatchObject({ code: '428C9' });
  });
});
