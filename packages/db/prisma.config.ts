import { existsSync } from 'node:fs';

import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env by itself. Load the repo's .env (if any) so
// `pnpm db:migrate` works locally without extra tooling; real environments set
// the variables directly.
const repoEnv = new URL('../../.env', import.meta.url);
if (existsSync(repoEnv)) process.loadEnvFile(repoEnv);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'node --enable-source-maps dist/seed.js',
  },
  datasource: {
    // Migrations need a direct (unpooled) connection: PgBouncer in transaction
    // mode, like Neon's pooled endpoint, can't run them (design §9.4). The app
    // itself always uses DATABASE_URL.
    url: process.env['DIRECT_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
});
