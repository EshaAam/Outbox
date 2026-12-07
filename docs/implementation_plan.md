# Outbox: Implementation Plan

This turns the architecture in [outbox_pipeline.md](outbox_pipeline.md) (§18) into small, reviewable tasks. It is the single place that tracks task status.

## Rules for this file

- **Status values:** `Backlog → Ready → In progress → Review → Done`.
- A task is **Done** only when its acceptance criteria are verified, and the progress log links the evidence (commands run and their results).
- Only the current milestone is broken down in detail. The next one is outlined, and later ones live in the design doc. Detail is added when a milestone starts, because implementation teaches things that make early detail wrong.
- Each task must end with an **observable result**: something you can run, see, or test. "Configured X" is not observable; "`pnpm typecheck` passes on a fresh clone" is.

---

## M0: Foundations

**Goal:** a reproducible, tested, empty-but-real platform. A fresh clone can install, start Postgres and Redis, boot the server in every role, run migrations, and pass tests and CI. No business features.

**Exit criteria (design §18.2):** `docker compose up` boots all roles; CI green.

### Decisions to confirm before M0.1

| # | Decision | Recommendation | Why |
|---|---|---|---|
| P1 | Node.js version | ~~Node 24 LTS~~ → **Node 26.14.0 LTS** (decided in [ADR-0001](adr/0001-toolchain-and-versions.md)) | Node 26 became Active LTS in Oct 2026, so the plan's Node 24 assumption was out of date |
| P2 | Package versions | Latest stable majors at the time each tool is introduced, **pinned exactly** and recorded in [ADR-0001](adr/0001-toolchain-and-versions.md) | Reproducible builds; versions change between design and code |
| P3 | Test runner | Jest (per design), **but check Prisma compatibility in M0.4 first** | Recent Prisma majors moved toward an ESM-first generated client, which can clash with Jest's CommonJS defaults. If it does, Vitest is the fallback, recorded as an ADR. Decide with evidence, not in advance. |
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

#### M0.3: Server skeleton with roles · `Ready`
- **Scope:** `apps/server`: NestJS on the Fastify adapter; `OUTBOX_ROLES` selects `api`, `dispatcher` or `worker` (any combination); Zod-validated config that fails fast; dev-only flags refuse to start in production; pino logging with redaction; `/healthz` and `/readyz` (Postgres check; Redis reported but not required); graceful shutdown on SIGTERM. Dispatcher and worker roles start as empty, clearly logged loops.
- **Out of scope:** any `/v1` route, Prisma models beyond the health check, BullMQ.
- **Acceptance criteria:**
  - The server starts with `api`, `dispatcher`, `worker` and `api,dispatcher,worker`, and logs which roles are active.
  - An invalid or missing config value exits non-zero with a readable message.
  - `NODE_ENV=production` with `OUTBOX_ALLOW_PRIVATE_TARGETS=true` refuses to start.
  - `/readyz` returns 503 while Postgres is stopped and 200 once it's back.
  - SIGTERM shuts down cleanly (exit code 0, pools closed).
  - Server container added to Compose.
- **Design refs:** §4.2, §5, §12.5 (item 6), §17.4.

#### M0.4: Database package and first migration · `Ready`
- **Scope:** `packages/db`: Prisma setup (pooled vs direct URL), first migration with `uuid_generate_v7()` and `organizations`; a seed script that creates one organization (idempotent); a spike on Prisma + test-runner compatibility (P3).
- **Out of scope:** `api_keys` (arrives in M1 with its hashing logic), events and everything else.
- **Acceptance criteria:**
  - `pnpm db:migrate` succeeds on an empty database, and a second run is a no-op.
  - `uuid_generate_v7()` returns a valid v7 UUID (version nibble `7`), and IDs generated later sort after earlier ones.
  - The seed script can run twice without creating a duplicate.
  - The P3 outcome is recorded (in ADR-0001 or a new ADR).
- **Design refs:** §7.1, §7.3 (Organization), §9.4.

#### M0.5: Test harness · `Backlog` (needs M0.3, M0.4)
- **Scope:** test runner config across the workspace; Testcontainers helpers for Postgres (and Redis, prepared for later); three exemplar tests: one unit, one DB integration (uuid v7 ordering), one HTTP (`/readyz` via Supertest).
- **Acceptance criteria:**
  - `pnpm test` runs all three tests green locally with Docker running.
  - Integration tests use a throwaway container, never the dev database.
  - A deliberately broken assertion fails the run (proves the harness isn't vacuous); revert it afterwards.
- **Design refs:** §15.1.

#### M0.6: CI · `Backlog` (needs M0.5; needs a GitHub remote)
- **Scope:** `.github/workflows/ci.yml`: install (pnpm cache) → lint → typecheck → test (Testcontainers on `ubuntu-latest`) → `prisma migrate diff` drift check.
- **Acceptance criteria:**
  - The workflow runs green on a push to `main`.
  - A lint error makes it fail (verified once, then reverted).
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
