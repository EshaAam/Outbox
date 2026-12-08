import pg from 'pg';

import { createPrismaClient, type PrismaClient } from './index.js';

export const DEMO_ORGANIZATION = { slug: 'demo', name: 'Demo Organization' } as const;

/**
 * Idempotent: upsert on the unique slug, so running the seed again changes
 * nothing and never creates a duplicate.
 */
export async function seed(prisma: PrismaClient): Promise<{ id: string; slug: string }> {
  return prisma.organization.upsert({
    where: { slug: DEMO_ORGANIZATION.slug },
    create: DEMO_ORGANIZATION,
    update: {},
    select: { id: true, slug: true },
  });
}

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL'];
  if (connectionString === undefined || connectionString === '') {
    process.stderr.write('Seed: DATABASE_URL is required\n');
    process.exitCode = 1;
    return;
  }

  const pool = new pg.Pool({ connectionString, max: 1 });
  const prisma = createPrismaClient(pool);
  try {
    const organization = await seed(prisma);
    process.stdout.write(`Seed: organization "${organization.slug}" is ${organization.id}\n`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

if (import.meta.main) {
  await main();
}
