import { type MigratedPostgres, startMigratedPostgres } from '@outbox/db/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** One migrated Postgres shared by every server test file. */
    databaseUrl: string;
  }
}

/**
 * Starts a single throwaway Postgres for the whole run instead of one per test
 * file, which kept up to six containers alive at once and used several GB of
 * memory. Files share it safely because each creates its own organizations
 * (unique slugs) and scopes every query and count to them.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const database: MigratedPostgres = await startMigratedPostgres();
  project.provide('databaseUrl', database.url);
  return () => database.stop();
}
