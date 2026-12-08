import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/** Same image as compose.yaml, plus PG18 to prove the uuid_generate_v7() wrapper branch. */
export const POSTGRES_IMAGES = {
  pg17: 'postgres:17.12-bookworm',
  pg18: 'postgres:18.7-bookworm',
} as const;

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);
const PRISMA_CLI = join(dirname(require.resolve('prisma/package.json')), 'build', 'index.js');

/**
 * Applies migrations with the real `prisma migrate deploy`, the same path that
 * production uses, rather than a test-only shortcut. Returns the CLI output.
 */
export async function migrate(databaseUrl: string): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [PRISMA_CLI, 'migrate', 'deploy'],
    {
      cwd: PACKAGE_DIR,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DIRECT_DATABASE_URL: databaseUrl,
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
      },
    },
  );
  return stdout;
}

/** A throwaway Postgres container, never the dev database. */
export async function startPostgres(image: string): Promise<StartedPostgreSqlContainer> {
  return new PostgreSqlContainer(image).start();
}

export interface MigratedPostgres {
  readonly url: string;
  readonly stop: () => Promise<void>;
}

/**
 * One call for other packages' integration tests: a fresh container with every
 * migration applied, exactly as `pnpm db:migrate` would leave a real database.
 */
export async function startMigratedPostgres(
  image: string = POSTGRES_IMAGES.pg17,
): Promise<MigratedPostgres> {
  const container = await startPostgres(image);
  try {
    const url = container.getConnectionUri();
    await migrate(url);
    return {
      url,
      stop: async () => {
        await container.stop();
      },
    };
  } catch (error) {
    await container.stop();
    throw error;
  }
}
