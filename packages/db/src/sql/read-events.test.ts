import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createOrgWithKey, type OrgWithKey } from '../testing/fixtures.js';
import { type EventPosition, getEvent, listEvents } from './read-events.js';

describe('listEvents / getEvent (PostgreSQL 17)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 3 });
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Inserts events with explicit created_at values; returns their IDs in insert order. */
  async function insertAt(org: OrgWithKey, createdAts: string[], type = 'a.b'): Promise<string[]> {
    const ids: string[] = [];
    for (const createdAt of createdAts) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO events (organization_id, api_key_id, event_type, payload, payload_bytes,
                             created_at)
         VALUES ($1, $2, $3, '{"n":1}', 7, $4) RETURNING id::text`,
        [org.organizationId, org.apiKeyId, type, createdAt],
      );
      ids.push(rows[0]?.id ?? '');
    }
    return ids;
  }

  /** Follows cursors page by page and returns every ID seen, in order. */
  async function pageThrough(organizationId: string, limit: number): Promise<string[]> {
    const seen: string[] = [];
    let after: EventPosition | undefined;
    for (let page = 0; page < 100; page++) {
      const rows = await listEvents(pool, {
        organizationId,
        limit,
        ...(after === undefined ? {} : { after }),
      });
      seen.push(...rows.map((row) => row.id));
      if (rows.length < limit) return seen;
      after = rows.at(-1)?.position;
    }
    throw new Error('pagination did not terminate');
  }

  it('returns each event exactly once when they share one timestamp', async () => {
    const org = await createOrgWithKey(pool);
    const same = '2026-12-08T10:00:00.123456Z';
    const ids = await insertAt(
      org,
      Array.from({ length: 10 }, () => same),
    );

    const seen = await pageThrough(org.organizationId, 3);

    expect(seen).toHaveLength(10);
    expect(new Set(seen)).toEqual(new Set(ids));
    // Ties on created_at are broken by id, descending.
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it('keeps microsecond precision: events 1 µs apart are neither skipped nor repeated', async () => {
    const org = await createOrgWithKey(pool);
    // All within one millisecond, which a millisecond-precision cursor collapses.
    const ids = await insertAt(org, [
      '2026-12-08T10:00:00.123001Z',
      '2026-12-08T10:00:00.123002Z',
      '2026-12-08T10:00:00.123003Z',
      '2026-12-08T10:00:00.123999Z',
    ]);

    const seen = await pageThrough(org.organizationId, 1);

    expect(seen).toEqual([...ids].reverse()); // newest first
    const [first] = await listEvents(pool, { organizationId: org.organizationId, limit: 1 });
    expect(first?.position.createdAtMicros).toBe('1796724000123999');
  });

  it('filters by type and by a half-open created window', async () => {
    const org = await createOrgWithKey(pool);
    const [early] = await insertAt(org, ['2026-12-01T00:00:00Z'], 'order.created');
    const [boundary] = await insertAt(org, ['2026-12-02T00:00:00Z'], 'order.created');
    const [late] = await insertAt(org, ['2026-12-03T00:00:00Z'], 'order.created');
    await insertAt(org, ['2026-12-02T12:00:00Z'], 'user.registered');

    const window = await listEvents(pool, {
      organizationId: org.organizationId,
      limit: 50,
      eventType: 'order.created',
      createdFrom: new Date('2026-12-02T00:00:00Z'), // inclusive
      createdBefore: new Date('2026-12-03T00:00:00Z'), // exclusive
    });

    expect(window.map((row) => row.id)).toEqual([boundary]);
    expect([early, late]).not.toContain(window[0]?.id);
  });

  it("never returns another organization's events", async () => {
    const orgA = await createOrgWithKey(pool);
    const orgB = await createOrgWithKey(pool);
    const [eventOfA] = await insertAt(orgA, ['2026-12-08T00:00:00Z']);

    expect(await listEvents(pool, { organizationId: orgB.organizationId, limit: 50 })).toEqual([]);
    expect(await getEvent(pool, orgB.organizationId, eventOfA ?? '')).toBeUndefined();
    expect((await getEvent(pool, orgA.organizationId, eventOfA ?? ''))?.payload).toEqual({ n: 1 });
  });
});
