import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The first 48 bits of a UUIDv7 are Unix milliseconds. */
function embeddedMillis(uuid: string): number {
  return Number.parseInt(uuid.replaceAll('-', '').slice(0, 12), 16);
}

describe.each([
  { major: 17, url: () => inject('pg17Url'), language: 'plpgsql' },
  { major: 18, url: () => inject('pg18Url'), language: 'sql' },
])('uuid_generate_v7() on PostgreSQL $major', ({ major, url, language }) => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url(), max: 2 });
  });
  afterAll(async () => {
    await pool.end();
  });

  it(`runs on PostgreSQL ${String(major)}`, async () => {
    const { rows } = await pool.query<{ v: number }>(
      "SELECT current_setting('server_version_num')::int / 10000 AS v",
    );
    expect(rows[0]?.v).toBe(major);
  });

  it(`uses the ${language} implementation for this major`, async () => {
    const { rows } = await pool.query<{ lanname: string; prosrc: string }>(
      `SELECT l.lanname, p.prosrc FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.proname = 'uuid_generate_v7'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lanname).toBe(language);
    if (major >= 18) expect(rows[0]?.prosrc).toContain('uuidv7()');
  });

  it('returns distinct UUIDs with version 7 and the RFC variant', async () => {
    const { rows } = await pool.query<{ id: string }>(
      'SELECT uuid_generate_v7()::text AS id FROM generate_series(1, 1000)',
    );
    const ids = rows.map((row) => row.id);

    expect(ids.every((id) => UUID_V7.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(1000);
  });

  it("embeds the database clock's current time in milliseconds", async () => {
    const { rows } = await pool.query<{ id: string; now_ms: string }>(
      `SELECT uuid_generate_v7()::text AS id,
              (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms`,
    );
    const row = rows[0];
    if (row === undefined) throw new Error('no row');

    expect(Math.abs(embeddedMillis(row.id) - Number(row.now_ms))).toBeLessThan(1000);
  });

  it('sorts IDs from separate calls in creation order', async () => {
    const generated: string[] = [];
    for (let i = 0; i < 200; i++) {
      const { rows } = await pool.query<{ id: string }>('SELECT uuid_generate_v7()::text AS id');
      generated.push(rows[0]?.id ?? '');
    }
    // Ask Postgres to sort them: uuid comparison is what indexes and ORDER BY use.
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id::text FROM unnest($1::uuid[]) AS id ORDER BY id',
      [generated],
    );

    expect(rows.map((row) => row.id)).toEqual(generated);
  });

  it('is the default for organizations.id', async () => {
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text',
      ['UUID test', `uuid-test-${randomUUID()}`],
    );

    expect(rows[0]?.id).toMatch(UUID_V7);
  });
});
