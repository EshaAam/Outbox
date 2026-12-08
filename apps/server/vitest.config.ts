import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Test files load workspace packages (@outbox/db, @outbox/contracts) from
  // source, like the editor, lint and typecheck do (ADR-0004), so a stale dist/
  // can never hide a bug. The rest of the list is Vite's default for server
  // code (defaultServerConditions). The global setup below is loaded outside
  // this environment and still uses @outbox/db's dist/; it only starts
  // containers and applies the migration SQL files, and fails loudly if dist/
  // is missing (`pnpm test` builds it first).
  ssr: {
    resolve: {
      conditions: ['@outbox/source', 'module', 'node', 'development|production'],
    },
  },
  test: {
    globalSetup: ['src/testing/global-setup.ts'],
    // Starting containers on a cold machine can take a while.
    hookTimeout: 180_000,
  },
});
