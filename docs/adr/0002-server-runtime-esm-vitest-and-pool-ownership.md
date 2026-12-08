# ADR-0002: Server runtime: ESM, Vitest, and Postgres pool ownership

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-08 |
| **Task** | M0.3 (Server skeleton with roles) |
| **Supersedes** | Implementation plan decision P3 (test runner); design §4.1 and §15.1 "Jest + Supertest" |

## Context

M0.3 created `apps/server`. Four decisions came out of it that later code depends on.

## Decisions

### 1. The server is an ES module

NestJS 12 (`@nestjs/core` 12.6.3) ships **only** as ESM (`"type": "module"`, no CommonJS build). That made the choice for us: `apps/server` has `"type": "module"`, and relative imports end in `.js` (`moduleResolution: nodenext`, already set in ADR-0001).

Known hazard: under ESM, two modules that import each other can fail at startup with "Cannot access X before initialization". Avoid import cycles between NestJS modules; use `forwardRef` only as a deliberate exception.

### 2. Vitest, not Jest

The design named Jest. Jest's ESM support is still officially experimental (Jest 30.5 docs, checked 2026-12-08), and the server is now ESM-only. The plan's P3 fallback was Vitest, and this is the evidence that triggers it. Pinned: `vitest` 5.1.2.

- In-process HTTP tests use Fastify's built-in `app.inject()` instead of Supertest. It goes through the real routing and serialization without opening a socket, and needs no extra dependency.
- Vitest compiles TypeScript with its own transformer, not `tsc`. The M0.3 app tests boot the real NestJS app, which proves the decorators work there. Every injection uses an explicit token (`@Inject(PG_POOL)`), so these tests don't depend on `emitDecoratorMetadata`.
- **Resolved in M0.5:** injecting by class type works under Vitest, so `unplugin-swc` isn't needed. However, Vitest (Vite 8) emits the `design:paramtypes` metadata **even when `emitDecoratorMetadata` is off**. This was checked by reading the metadata directly, with the flag off and the cache cleared. The production `tsc` build obeys the flag, so turning it off would break DI in production while every test stayed green. `src/di.test.ts` therefore also asserts that the server's `tsconfig.json` keeps both decorator flags on. Removing the flag was confirmed to fail that check.

### 3. One Postgres pool per process, owned by `DatabaseModule`

- `DatabaseModule` creates the only `pg.Pool` (max 5, 2 s connect timeout) and is the only code that calls `pool.end()`, in `onApplicationShutdown`. That hook runs after the HTTP server has closed, so in-flight requests can still finish their queries.
- Everything that talks to Postgres takes the pool through the `PG_POOL` token. **M0.4:** build Prisma's adapter from this pool (`new PrismaPg(pool)`, leaving `disposeExternalPool` false, which `@prisma/adapter-pg` 7.10.1 supports). Don't let Prisma open a second, independently sized pool.
- The pool has an `'error'` listener. When Postgres restarts, idle connections receive error `57P01`, and without a listener Node crashes the process. This was verified: stopping Postgres made `/readyz` return 503 with zero restarts.

### 4. Our own signal handling instead of NestJS `enableShutdownHooks()`

After closing the app, NestJS re-sends the signal to the process, so a clean shutdown exits with **143**, not 0, and there's no deadline. `createShutdownHandler` (`src/shutdown.ts`) handles signals instead:
- It shuts down exactly once; a second signal is ignored.
- A clean close exits 0.
- A failed close, or one that passes `SHUTDOWN_TIMEOUT_MS` (default 10 s), exits 1.
- Compose's `stop_grace_period` (15 s) is longer than that deadline, so the app's own timeout fires before Docker sends SIGKILL.

## Smaller choices made in M0.3

- **No `@nestjs/terminus`.** A ~30-line health controller with one SQL query is easier to understand.
- **`/healthz` and `/readyz` are mounted in every role.** Worker- and dispatcher-only containers need health checks too.
- **`/readyz` doesn't check Redis yet.** Nothing uses Redis until M2.
- **Config is validated in `main.ts`, before NestJS starts,** by a pure function (`loadConfig`).
  - Errors name the variable and the rule, never the value, because `DATABASE_URL` contains the password. Tests check this.
  - Development-only flags are refused only when `true` in production; an explicit `false` is fine.
  - Malformed booleans are refused in every environment.
- **Log redaction is tested end-to-end through real pino-http.** Health probes are excluded with nestjs-pino's route-level `exclude`. Fastify's middleware layer rewrites `req.url`, so a URL check inside pino-http never matched; this was found and fixed in M0.3.
- **The Docker image** is based on `node:26.14.0-bookworm-slim` and built in multiple stages.
  - `pnpm deploy --prod --legacy` copies only production dependencies into the final image. `--legacy` avoids having to enable `injectWorkspacePackages`, since the server has no workspace dependencies yet. Revisit in M0.4, when it will depend on `packages/db`.
  - The container runs as the non-root `node` user, and Node is PID 1, so it receives SIGTERM directly.
