import { readdirSync } from 'node:fs';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { migrate } from './testing/postgres.js';

// Every migration folder in the repo; the tests check all of them were applied.
const MIGRATIONS = readdirSync(new URL('../prisma/migrations', import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

describe('migrations (PostgreSQL 17)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 2 });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('applied every migration to the empty database', () => {
    expect(MIGRATIONS.length).toBeGreaterThan(0);
    for (const migration of MIGRATIONS) {
      expect(inject('pg17FirstMigrateOutput')).toContain(migration);
    }
    expect(inject('pg17FirstMigrateOutput')).toContain(
      'All migrations have been successfully applied.',
    );
  });

  it('is a no-op when run a second time', async () => {
    const output = await migrate(inject('pg17Url'));

    expect(output).toContain('No pending migrations to apply.');
    const { rows } = await pool.query<{ applied: string }>(
      'SELECT count(*) AS applied FROM _prisma_migrations WHERE finished_at IS NOT NULL',
    );
    expect(Number(rows[0]?.applied)).toBe(MIGRATIONS.length);
  });

  it('creates organizations with the expected columns', async () => {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'organizations'
       ORDER BY ordinal_position`,
    );

    expect(rows).toEqual([
      {
        column_name: 'id',
        data_type: 'uuid',
        is_nullable: 'NO',
        column_default: 'uuid_generate_v7()',
      },
      { column_name: 'name', data_type: 'text', is_nullable: 'NO', column_default: null },
      { column_name: 'slug', data_type: 'text', is_nullable: 'NO', column_default: null },
      {
        column_name: 'created_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'NO',
        column_default: 'CURRENT_TIMESTAMP',
      },
    ]);
  });

  it('enforces a unique slug', async () => {
    await pool.query("INSERT INTO organizations (name, slug) VALUES ('A', 'unique-slug-test')");

    await expect(
      pool.query("INSERT INTO organizations (name, slug) VALUES ('B', 'unique-slug-test')"),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
