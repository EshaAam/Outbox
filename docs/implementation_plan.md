# Outbox: Implementation Plan

This turns the architecture in [outbox_pipeline.md](outbox_pipeline.md) (§18) into small, reviewable tasks. It is the single place that tracks task status.

## Rules for this file

- **Status values:** `Backlog → Ready → In progress → Review → Done`.
- A task is **Done** only when its acceptance criteria are verified, and the progress log links the evidence (commands run and their results).
- Only the current milestone is broken down in detail. The next one is outlined, and later ones live in the design doc. Detail is added when a milestone starts, because implementation teaches things that make early detail wrong.
- Each task must end with an **observable result**: something you can run, see, or test. "Configured X" is not observable; "`pnpm typecheck` passes on a fresh clone" is.

---

## M0: Foundations

**Status: complete (2026-12-08).** **Goal:** a reproducible, tested, empty-but-real platform. A fresh clone can install, start Postgres and Redis, boot the server in every role, run migrations, and pass tests and CI. No business features.

**Exit criteria (design §18.2):** `docker compose up` boots all roles; CI green.

### Decisions to confirm before M0.1

| # | Decision | Recommendation | Why |
|---|---|---|---|
| P1 | Node.js version | ~~Node 24 LTS~~ → **Node 26.14.0 LTS** (decided in [ADR-0001](adr/0001-toolchain-and-versions.md)) | Node 26 became Active LTS in Oct 2026, so the plan's Node 24 assumption was out of date |
| P2 | Package versions | Latest stable majors at the time each tool is introduced, **pinned exactly** and recorded in [ADR-0001](adr/0001-toolchain-and-versions.md) | Reproducible builds; versions change between design and code |
| P3 | Test runner | ~~Jest~~ → **Vitest 5.1.2** (decided in M0.3, [ADR-0002](adr/0002-server-runtime-esm-vitest-and-pool-ownership.md)) | The evidence came earlier than expected: NestJS 12 ships only as ESM, and Jest's ESM support is still experimental. |
| P4 | Local service versions | `postgres:17` and `redis:7` images | Local must match the "PostgreSQL 17-compatible" decision (design O5) and common free-tier Redis versions |
| P5 | First migration contents | Only what M0 needs: `uuid_generate_v7()` + `organizations` | "Tenancy in the schema from M0" means the *pattern* (`organization_id` + composite FKs on every tenant table) starts now. Each later milestone adds its own tables following it; there's no speculative schema. |

### Tasks

#### M0.1: Workspace and toolchain · `Done` (2026-12-07)
- **Scope:** root `package.json` (scripts: `build`, `lint`, `typecheck`, `test`, `format`, `format:check`), `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`), ESLint (flat config, typescript-eslint) + Prettier, `.nvmrc`, `.editorconfig`, `.gitattributes`, `engines` and `devEngines` fields.
- **Out of scope:** any app or package code; Docker.
- **Acceptance criteria:**
  - A fresh clone runs `pnpm install` with no errors or peer-dependency warnings left unexplained. ✅
  - `pnpm lint`, `pnpm typecheck` and `pnpm format:check` all pass (on an empty workspace). ✅
  - Exact versions are recorded in `docs/adr/0001-toolchain-and-versions.md`. ✅
- **Design refs:** §4.1, §4.3.

#### M0.2: Local infrastructure · `Done` (2026-12-08)
- **Scope:** root `compose.yaml` (moved from `infra/compose/`; see design v0.2.1) with `postgres:17.12-bookworm` and `redis:7.4.12-bookworm` (`maxmemory-policy noeviction`, AOF `everysec`), healthchecks, named volumes, ports bound to `127.0.0.1`; `.env.example`; `pnpm infra:up|down|reset`.
- **Out of scope:** app containers (added in M0.3), observability profile (M6).
- **Acceptance criteria:**
  - `docker compose up -d` reaches `healthy` for both services. ✅
  - `redis-cli CONFIG GET maxmemory-policy` returns `noeviction`. ✅
  - `.env.example` documents every variable, and no real secrets are committed. ✅
- **Design refs:** §10.1, §17.2.

#### M0.3: Server skeleton with roles · `Done` (2026-12-08)
- **Scope:** `apps/server`: NestJS 12 (ESM) on the Fastify adapter; `OUTBOX_ROLES` selects any of the 7 non-empty role combinations; Zod-validated config that fails fast; dev-only flags refused in production when `true`; pino logging with tested redaction; `/healthz` and `/readyz` in every role (Postgres check; Redis deferred to M2, when it's first used); one `pg` pool owned by `DatabaseModule`; graceful shutdown with a deadline. Dispatcher and worker roles log start and stop; there are no loops yet. Decisions: [ADR-0002](adr/0002-server-runtime-esm-vitest-and-pool-ownership.md).
- **Out of scope:** any `/v1` route, Prisma, BullMQ, Redis.
- **Acceptance criteria:**
  - The server starts with each role combination and logs which roles are active. ✅ (7/7 in-process; `api`, `dispatcher`, `worker` and all three in the container)
  - An invalid or missing config value exits non-zero with a readable message that never contains secret values. ✅
  - `NODE_ENV=production` with a dev-only flag set to `true` refuses to start; `false` is accepted. ✅
  - `/readyz` returns 503 while Postgres is stopped and 200 once it's back, without the process crashing. ✅
  - SIGTERM runs the shutdown hooks, closes the HTTP server and then the pool, and exits 0 within the timeout. ✅
  - Server container added to Compose. ✅
- **Design refs:** §4.2, §5, §12.5 (item 6), §17.4.

#### M0.4: Database package and first migration · `Done` (2026-12-08)
- **Scope:** `packages/db`: Prisma 7.10.1 (stable; `latest` was an RC); pooled vs direct URL; the first migration with `uuid_generate_v7()` (PG18 wrapper or PG17 implementation) and a minimal `organizations` table; an idempotent seed; `createPrismaClient(pool)`; Testcontainers integration tests on PG17 and PG18 (moved forward from M0.5); and an `allowBuilds` policy for install scripts. Decisions are in [ADR-0003](adr/0003-database-package-prisma-uuidv7-and-install-scripts.md).
- **Out of scope:** `api_keys` (arrives in M1 with its hashing logic), events and everything else; wiring Prisma into the server (M1.2, its first user).
- **Acceptance criteria:**
  - `pnpm db:migrate` succeeds on an empty database, and a second run is a no-op. ✅
  - `uuid_generate_v7()` returns a valid v7 UUID, and IDs from separate calls sort in creation order (exact guarantee in ADR-0003). ✅ on PG17 and PG18
  - The seed script can run twice without creating a duplicate. ✅
  - A Prisma client runs on the pool it's given and never closes it, so a process has one pool. ✅ The server will use it from M1.2.
- **Design refs:** §7.1, §7.3 (Organization), §9.4.

#### M0.5: Test harness · `Done` (2026-12-08)
- **Scope (reduced; Vitest and the Postgres Testcontainers setup arrived in M0.3 and M0.4):**
  - Let `apps/server` tests use a real, migrated Postgres container, reusing the `packages/db` helper instead of copying it.
  - An HTTP test that `/readyz` returns 200 against that database (`app.inject()`).
  - Check whether injecting by class type works under Vitest's transformer; add `unplugin-swc` if not (ADR-0002).
  - A Redis helper is **not** included; it arrives with BullMQ in M2.
- **Acceptance criteria:**
  - `pnpm test` runs the server's real-database tests green with Docker running. ✅
  - Integration tests use a throwaway container, never the dev database. ✅
  - A deliberately broken assertion fails the run (proves the harness isn't vacuous); revert it afterwards. ✅
- **Design refs:** §15.1.

#### M0.6: CI · `Done` (2026-12-08)
- **Scope:** `.github/workflows/ci.yml`, with two parallel jobs.
  - **checks:** install (pnpm store cache) → lint → format check → typecheck → build → test (Testcontainers on `ubuntu-latest`).
  - **migrations:** a Postgres 17 service; migrate an empty database, check a second run applies nothing, then the `prisma migrate diff --exit-code` drift check.
  - Actions are pinned to commit SHAs, `permissions: contents: read`, and runs on the same ref cancel each other.
  - The repo is public, so GitHub Actions minutes are free ($0 rule).
- **Acceptance criteria:**
  - The workflow runs green on a push to `main`. ✅ (run 48008768397)
  - A lint error makes it fail. ✅ It failed for real in the first run (48007683950), as described in the progress log.
- **Design refs:** §15.6.

### Dependency order

```mermaid
flowchart LR
    T1[M0.1 Workspace] --> T2[M0.2 Compose]
    T2 --> T3[M0.3 Server skeleton]
    T2 --> T4[M0.4 DB package]
    T3 --> T5[M0.5 Test harness]
    T4 --> T5
    T5 --> T6[M0.6 CI]
```

---

## M1: Ingestion and transactional outbox (outline; broken down when M0 is done)

- M1.1 Error handling: problem+json, request IDs, `/v1` routing conventions
- M1.2 API keys: table, generation, peppered hash, prefix lookup, scopes, guard that resolves the organization; seed adds one key
- M1.3 `events` + `outbox_messages` tables (tenancy pattern)
- M1.4 `POST /v1/events`: validation, payload limits, atomic event + outbox insert
- M1.5 Ingestion idempotency (`Idempotency-Key`, request hash, concurrent-request test)
- M1.6 `GET /v1/events` (+ detail) with keyset pagination
- M1.7 Ingestion rate limiting with a Redis-down fallback
- Exit: concurrent idempotency and atomicity tests pass; a second org cannot read the first's events.

## Later milestones

M2–M7 are defined in [outbox_pipeline.md §18.2](outbox_pipeline.md).

---

## Progress log

Newest first. Each entry: date, task, outcome, evidence (commands and results), follow-ups.

- **2026-12-08: M0.6 Done. M0 complete.** GitHub Actions CI runs on every push to `main` and on pull requests. Both M0 exit criteria are now met: `docker compose up` boots all roles (M0.3), and CI is green.

  Evidence:
  - **First run, 48007683950 (commit `6dd39b2`): failed.** The migrations job passed every step. The checks job failed at `pnpm lint`, and the later steps were skipped.
    - The cause was a real fresh-clone bug that local runs hid. `apps/server`'s test imports types from `@outbox/db/testing`, which come from `packages/db/dist`. A clean checkout has no `dist/` when lint runs, so the type-aware linter saw unresolved types (9 errors).
    - It reproduced locally by deleting `dist/`: the same 9 errors.
    - This run also serves as the acceptance check that a lint error fails CI. The failure was genuine, not staged, so no throwaway branch was needed.
  - **Fix, `8631323`:** `pnpm lint` first builds `packages/*` through Turborepo (cached), the same dependency `typecheck` already has.
    - Verified locally from a deleted `dist/`.
    - Verified in a fresh `git clone` of the repo: `install --frozen-lockfile`, `lint`, `format:check` and `typecheck` all exit 0.
  - **Second run, 48008768397 (commit `8631323`): success.**
    - checks (73 s): install 4 s, lint 5 s, format 1 s, typecheck 2 s, build 2 s, test 25 s.
    - migrations (38 s): migrate on an empty database, second run "No pending migrations to apply.", drift check with no differences.
    - The run's test counts are visible in the run's log on GitHub. Downloading logs through the API needs authentication, so I didn't read them myself; the 25 s duration matches the container tests running.
  - Actions are pinned to commit SHAs: checkout v7.0.1, pnpm/action-setup v6.1.1 (its annotated tag peeled to the commit `73e4699`), setup-node v7.2.0.

  Not done: `actionlint` couldn't run locally, because the sandbox blocked the Docker command. GitHub's own validation passed in both runs.

- **2026-12-08: M0.5 Done.** The server tests now run against a real, migrated Postgres container, using the `@outbox/db/testing` helper (`startMigratedPostgres`), not a copy. `/readyz` is tested for a 200 response against that database. Class-type DI under Vitest is answered (ADR-0002, updated).

  Found while building:
  - Vitest emits decorator metadata even with `emitDecoratorMetadata` off, so tests alone can't notice the production build losing DI. `di.test.ts` now also checks the server's `tsconfig.json` keeps both decorator flags on.
  - With Docker not running, the integration test's teardown threw a second, misleading error. It's now guarded, so only the real cause is reported.

  Evidence:
  - `pnpm test`: the server's 71 tests (6 files) and the database package's 19 (3 files) pass, run twice to check stability.
  - Class-type injection works under Vitest. Reading `design:paramtypes` directly showed `[Dependency]` with the flag both on and off (cache cleared).
  - `/readyz` returns 200 and `{ status: 'ready', checks: { postgres: 'up' } }` against the container, and Postgres's `pg_stat_activity` shows connections named `outbox-api`, proving the server's own pool answered.
  - Mutation checks, both reverted:
    - Renaming the pool's `application_name` failed the own-pool test.
    - Turning `emitDecoratorMetadata` off failed the config check.
  - Timing: the first in-process boot takes about 240 ms; later boots take 12–20 ms. One 5-second timeout happened only while Docker was down and Testcontainers was probing for a runtime; it didn't recur.
  - The server image still builds and contains only production dependencies (no `@outbox/db`). `/readyz` returns 200, and stopping it exits 0.
  - `pnpm install --frozen-lockfile`, `lint`, `format:check`, `typecheck` and `build` all pass. No test containers are left after a run.

  Follow-up: Docker must be running for `pnpm test`. CI provides it on `ubuntu-latest` (M0.6).

- **2026-12-08: M0.4 Done.** `packages/db` added, with Prisma 7.10.1, the first migration, a seed, `createPrismaClient(pool)` and Testcontainers tests on PG17 and PG18. Decisions are in [ADR-0003](adr/0003-database-package-prisma-uuidv7-and-install-scripts.md). Two approved deviations from the plan: `organizations` starts with only the columns used now, and Testcontainers arrived here instead of in M0.5.

  Found while building:
  - pnpm 12 fails the install on install scripts nobody decided on, which led to the `allowBuilds` policy.
  - Prisma 7 no longer reads `.env` by itself.
  - The CLI's update banner recommends the 8.0 release candidate; it's ignored.

  Evidence:
  - Local dev database (empty, 0 tables): `pnpm db:migrate` reported "Applying migration `20261207213104_init` … All migrations have been successfully applied." A second run reported "No pending migrations to apply."
    - The catalog shows `organizations` and `_prisma_migrations`, with `uuid_generate_v7` in `plpgsql` (the PG17 branch).
  - `pnpm db:seed` run twice returned the same organization ID, and the table has exactly one row. The ID's version nibble is 7.
  - `prisma migrate diff --from-config-datasource --to-schema …` reported "No difference detected."
  - `pnpm test`: the server's 67 tests and the database package's 19 pass. The cold database run took about 60 s, mostly image downloads.
    - UUIDs, on both PG17 and PG18: the server version is the expected major, and the implementation language is right for it (`plpgsql`, or a `sql` wrapper around `uuidv7()`).
    - 1,000 unique valid IDs; the embedded time is within one second of the database clock; 200 separate calls sort in creation order; the column default works.
    - The migration's second run is a no-op; the exact columns are checked; duplicate slugs are rejected (`23505`).
    - Prisma uses the given pool (`totalCount` goes from 0 to more than 0), and `$disconnect()` leaves it open and working.
    - The seed is idempotent.
  - Mutation check:
    - Setting the version byte to `0x60` failed the two PG17 UUID tests; PG18 was unaffected, which proves the branches are tested separately.
    - Setting `disposeExternalPool: true` failed the pool test.
    - Both changes were reverted byte-for-byte.
  - `pnpm install --frozen-lockfile`, `lint`, `format:check`, `typecheck` and `build` all pass.
  - After the run, no Testcontainers containers were left behind.

  Follow-ups:
  - M1.2 wires `createPrismaClient(PG_POOL)` into the server.
  - The server's Docker build then needs `@outbox/db` built, and `pnpm deploy --legacy` needs another look.
  - Retention and quota columns arrive with their milestones.

- **2026-12-08: M0.3 Done.** `apps/server` is a NestJS 12 app with role-based modules, validated config, redacted logging, health endpoints, a single owned pg pool and graceful shutdown. Decisions are in [ADR-0002](adr/0002-server-runtime-esm-vitest-and-pool-ownership.md): the server is ESM, Vitest replaces Jest, `DatabaseModule` owns the only pool, and signals are handled by our own code. An external review's six refinements were all checked and adopted (seven combinations, `postgresql://`, explicit `false` allowed in production, pool ownership, measured shutdown, redaction tests).

  Found while building:
  - NestJS's `enableShutdownHooks()` would exit 143, not 0.
  - An unhandled pool `'error'` would crash the process on a Postgres restart.
  - The probe-log filter never matched under Fastify (`req.url` is rewritten).

  Evidence:
  - `pnpm test`: 4 files, 67 tests pass.
    - Config: all 7 role combinations, both URL schemes, dev flags true/false/malformed in each environment, and no secret in any error.
    - Role modules: all 7 combinations both as a pure mapping and as a booted app.
    - `/readyz` returns 503 when Postgres is unreachable.
    - The real app shuts down cleanly: exit 0, role hook runs, `pool.ended` is true, and new connections are refused.
    - Shutdown edge cases: failed close and hung close both exit 1; a second signal is ignored.
    - Redaction runs through real pino-http. Removing the cookie rule makes both redaction tests fail, so they aren't vacuous.
  - `pnpm lint`, `typecheck`, `build` and `format:check` all pass, and `pnpm install --frozen-lockfile` is clean.
  - Container (`docker compose up --build`):
    - Server is healthy, and `/healthz` and `/readyz` return 200.
    - The image (about 400 MB) holds only production dependencies and runs as the `node` user.
    - Probe requests aren't logged.
    - Single-role containers each log only their own role.
  - Bad config in the container exits 1 for an empty `DATABASE_URL`, `OUTBOX_ROLES=api,bogus`, `PORT=abc`, a `mysql://` URL with a password (the password isn't printed) and `OUTBOX_ALLOW_PRIVATE_TARGETS=true`. With `OUTBOX_ALLOW_PRIVATE_TARGETS=false` it starts.
  - Postgres outage: `docker compose stop postgres` made `/readyz` return 503 in about 2 s. The pool logged `57P01` on an idle connection, and the server had 0 restarts. After `start`, `/readyz` returned 200.
  - SIGTERM: `docker compose stop server` exits **0** in 0.68 s. The log order is: shutdown started (SIGTERM), worker, dispatcher and api roles stopping, Postgres pool closed, shutdown complete. Requests afterwards are refused.
  - `pnpm dev` with a `.env`: watch compile, all roles start, pretty logs, `/readyz` returns 200.

  Not covered:
  - A shutdown that actually overruns its deadline is only tested with fake timers, not in the container.
  - `/readyz` returning 200 against a real database has no automated test yet; that's M0.5's Testcontainers test.

- **2026-12-08: M0.2 Done.** Root `compose.yaml` with Postgres 17.12 and Redis 7.4.12; image tags pin the Debian release, because a glibc collation change can corrupt text indexes in an existing volume. One deviation: the file is at the repo root instead of `infra/compose/`, so `docker compose up` works from a fresh clone (design v0.2.1).

  Evidence:
  - `docker compose config --quiet` passes.
  - `pnpm infra:up` (`up -d --wait`) brought both containers to `healthy`.
  - Redis: `CONFIG GET` returns `maxmemory-policy noeviction`, `appendonly yes` and `appendfsync everysec`; the server is 7.4.12.
  - Postgres: `PostgreSQL 17.12 (Debian 17.12-1.pgdg12+1)`, timezone `Etc/UTC`, encoding `UTF8`.
  - A Redis key and a Postgres row both survived `docker compose restart`. The probe data was removed afterwards.
  - A `.env` with `POSTGRES_PORT=5433` changed the published port; `.env` is gitignored and `.env.example` is not.
  - `pnpm lint`, `format:check` and `typecheck` still pass.

  Follow-ups:
  - M0.3 adds the server container to Compose.
  - Connection-string variables arrive with the code that reads them (M0.3, M0.4).

- **2026-12-07: M0.1 Done.** Workspace and toolchain created; versions and reasoning in [ADR-0001](adr/0001-toolchain-and-versions.md). Two deviations from the plan:
  - Node 26 instead of 24 (Node 26 is now the Active LTS).
  - TypeScript 6.0.3 instead of 7.0 (typescript-eslint supports only `<6.1`).

  Evidence:
  - `pnpm install --frozen-lockfile` in a copy containing only the committed files: no errors, no peer warnings, Node 26.14.0 downloaded via `devEngines`.
  - `pnpm lint`, `pnpm format:check` and `pnpm typecheck` all exit 0. `typecheck` runs 0 packages so far (`No tasks were executed`), which is expected with no packages.
  - A temporary probe package proved the checks are not vacuous:
    - `typecheck` failed with TS2322 on `xs[0]`.
    - `lint` reported 6 errors, including `no-explicit-any` and `no-floating-promises`.
    - `format:check` flagged the unformatted file.

    The probe was then deleted, and all checks pass again.

  Follow-ups:
  - M0.4: pick a stable Prisma release, because npm `latest` is currently `8.0.0-rc.40`.
  - npm refuses to run inside the repo unless the global Node is 26.14.0. Use pnpm.

- **2026-12-07:** Planning. Design v0.2 written and reviewed; `CLAUDE.md`, `.gitignore` and this plan created. No application code yet. Next: the developer reviews v0.2 and freezes it, makes the baseline commit, and confirms P1–P5, then M0.1.
