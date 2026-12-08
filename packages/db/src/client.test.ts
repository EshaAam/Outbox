import pg from 'pg';
import { afterEach, describe, expect, inject, it } from 'vitest';

import { createPrismaClient } from './index.js';
import { DEMO_ORGANIZATION, seed } from './seed.js';

let pool: pg.Pool | undefined;

afterEach(async () => {
  if (pool && !pool.ended) await pool.end();
  pool = undefined;
});

function freshPool(): pg.Pool {
  pool = new pg.Pool({ connectionString: inject('pg17Url'), max: 3 });
  return pool;
}

describe('createPrismaClient', () => {
  it("runs Prisma's queries on the pool it was given", async () => {
    const shared = freshPool();
    const prisma = createPrismaClient(shared);
    expect(shared.totalCount).toBe(0);

    await prisma.organization.count();

    // The connection Prisma used was opened by our pool, not by a hidden one.
    expect(shared.totalCount).toBeGreaterThan(0);
    await prisma.$disconnect();
  });

  it('leaves the shared pool open after $disconnect()', async () => {
    const shared = freshPool();
    const prisma = createPrismaClient(shared);
    await prisma.organization.count();

    await prisma.$disconnect();

    expect(shared.ended).toBe(false);
    const { rows } = await shared.query<{ one: number }>('SELECT 1 AS one');
    expect(rows[0]?.one).toBe(1);
  });
});

describe('seed', () => {
  it('creates the demo organization once, however often it runs', async () => {
    const prisma = createPrismaClient(freshPool());

    const first = await seed(prisma);
    const second = await seed(prisma);

    expect(second.id).toBe(first.id);
    expect(await prisma.organization.count({ where: { slug: DEMO_ORGANIZATION.slug } })).toBe(1);
    await prisma.$disconnect();
  });
});
