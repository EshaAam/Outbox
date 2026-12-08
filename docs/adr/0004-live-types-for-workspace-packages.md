# ADR-0004: Live types for workspace packages

| | |
|---|---|
| **Status** | Accepted; amended 2026-12-08 (tests load source) |
| **Date** | 2026-12-08 |
| **Context task** | Found during M1.6 |
| **Supersedes** | M0.6's "lint builds `packages/*` first" workaround |

## Context

`apps/server` imports `@outbox/db` and `@outbox/contracts`. Their `exports` pointed only at `dist/`, so TypeScript, and the type-aware ESLint that depends on it, read those packages' types from **build output**. That caused the same failure three ways:

- **M0.6:** CI linted a fresh clone before anything was built, and the types didn't resolve. The workaround was to make `pnpm lint` build the packages first.
- **M1.6:** the editor's ESLint server loaded `@outbox/db` while `dist/` was mid-rebuild. It kept reporting `EventPosition` as "a type that cannot be resolved", while the command line was clean.
- **Generally:** after any schema or contract change, the editor shows stale types until someone rebuilds.

## Decision

Each workspace package exports its TypeScript source under a custom condition, and its compiled output as the default:

```json
"exports": {
  ".": { "@outbox/source": "./src/index.ts", "default": "./dist/index.js" }
}
```

- `tsconfig.base.json` sets `"customConditions": ["@outbox/source"]`. The editor, `tsc --noEmit` and type-aware ESLint therefore resolve **source**, and never depend on `dist/` existing or being current.
- **At runtime,** Node doesn't know the condition, so it loads `dist/`. ~~Vitest loads `dist/` too, so tests exercise the compiled package, the way production does.~~ Amended in M1.8: Vitest loads source as well (see below).
- **Production build:** `apps/server/tsconfig.build.json` sets `"customConditions": []`, so `tsc` compiles the server against the packages' `.d.ts` files. Source files from other packages never enter the server's program or its `dist/`.
- `pnpm lint` is plain `eslint .` again. The M0.6 pre-build is no longer needed.

## Consequences

- **Verified:** with every `dist/` deleted, the server typecheck and the full type-aware lint pass. The production build contains no files from other packages. All 364 tests pass, and the Docker image builds and serves.
- **A new package** must follow the same pattern: a `@outbox/source` entry pointing at `src/`, and `default` pointing at `dist/`. A new app's production `tsconfig.build.json` sets `customConditions: []`.
- **Typecheck now checks other packages' source** with the consumer's compiler options. They share `tsconfig.base.json`, so this hasn't caused differences. If it ever does, the consumer's options are the ones that matter.
- **Editors that already loaded the old view** need their ESLint and TypeScript servers restarted once.

## Amendment (2026-12-08, M1.8): tests load source too

**Problem.** Loading `dist/` in tests made a direct `vitest run` test whatever was last built. During M1.8's mutation checks, removing the organization filter from `getEvent()` in `packages/db/src` left the cross-tenant tests green, because the server tests were still running the old `dist/`. `pnpm test` was safe only because Turborepo builds dependencies first; running Vitest directly, which is the everyday workflow, gave false confidence.

**Change.** `apps/server/vitest.config.ts` puts `@outbox/source` first in `ssr.resolve.conditions`, followed by Vite's default server conditions. Server test files now run the same code the editor, lint and typecheck see.

**One exception, the global setup.** Vitest loads `src/testing/global-setup.ts` outside that environment; neither top-level `resolve.conditions`, `server.deps.inline` nor `noExternal` changed this in Vitest 5.1.2. The global setup therefore still imports `@outbox/db/testing` from `dist/`. This is acceptable for now: it's test harness code, not code under test. It only starts containers and applies the migration SQL files, which are read from `prisma/` and never compiled. If `dist/` is missing it fails loudly, and `pnpm test` builds first.

**What still checks the compiled output:** `pnpm build` (with `customConditions: []`) compiles it locally and in CI. The Docker image runs it, and is built and smoke-tested by hand when a task changes the server; CI doesn't build the image yet. The packages contain no decorators or other constructs whose transform differs between Vite and `tsc`.

**Verified,** with an up-to-date, correct `dist/` in place, so only the source was wrong:
- `getEvent()` without its organization filter: 3 tests fail (2 cross-tenant, 1 in the read tests);
- `listEvents()` without it: 3 cross-tenant tests fail;
- `@outbox/contracts`' event-type pattern loosened to `/^.+$/`: the ingest validation test fails;
- everything restored: all pass.
