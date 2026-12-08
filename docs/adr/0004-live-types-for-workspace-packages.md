# ADR-0004: Live types for workspace packages

| | |
|---|---|
| **Status** | Accepted |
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
- **At runtime,** Node and Vitest don't know the condition, so they load `dist/`. Tests still exercise the compiled package, the way production does.
- **Production build:** `apps/server/tsconfig.build.json` sets `"customConditions": []`, so `tsc` compiles the server against the packages' `.d.ts` files. Source files from other packages never enter the server's program or its `dist/`.
- `pnpm lint` is plain `eslint .` again. The M0.6 pre-build is no longer needed.

## Consequences

- **Verified:** with every `dist/` deleted, the server typecheck and the full type-aware lint pass. The production build contains no files from other packages. All 364 tests pass, and the Docker image builds and serves.
- **A new package** must follow the same pattern: a `@outbox/source` entry pointing at `src/`, and `default` pointing at `dist/`. A new app's production `tsconfig.build.json` sets `customConditions: []`.
- **Typecheck now checks other packages' source** with the consumer's compiler options. They share `tsconfig.base.json`, so this hasn't caused differences. If it ever does, the consumer's options are the ones that matter.
- **Editors that already loaded the old view** need their ESLint and TypeScript servers restarted once.
