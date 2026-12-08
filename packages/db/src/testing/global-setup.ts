import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

import { migrate, POSTGRES_IMAGES, startPostgres } from './postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    pg17Url: string;
    pg18Url: string;
    /** Output of the first `migrate deploy`, run against the empty PG17 database. */
    pg17FirstMigrateOutput: string;
  }
}

/**
 * Starts one migrated container per Postgres major for the whole test run.
 * Containers take seconds to start, so test files share them; each test keeps
 * its own data distinct (unique slugs) instead of resetting the database.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const containers: StartedPostgreSqlContainer[] = [];
  try {
    const [pg17, pg18] = await Promise.all([
      startPostgres(POSTGRES_IMAGES.pg17),
      startPostgres(POSTGRES_IMAGES.pg18),
    ]);
    containers.push(pg17, pg18);

    const [pg17Output] = await Promise.all([
      migrate(pg17.getConnectionUri()),
      migrate(pg18.getConnectionUri()),
    ]);

    project.provide('pg17Url', pg17.getConnectionUri());
    project.provide('pg18Url', pg18.getConnectionUri());
    project.provide('pg17FirstMigrateOutput', pg17Output);
  } catch (error) {
    await Promise.all(containers.map((container) => container.stop()));
    throw error;
  }

  return async () => {
    await Promise.all(containers.map((container) => container.stop()));
  };
}
