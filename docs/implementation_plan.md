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

## M1: Ingestion and transactional outbox

**Goal:** a producer with an API key can submit events and read them back. Each accepted event is stored in the same transaction as its outbox message. Retries with an `Idempotency-Key` never create duplicates. One organization can never see another's events.

**Exit criteria (design §18.2):** concurrent-idempotency and atomicity tests pass; a second organization can't read the first's events.

**Design refs:** §7.3 (API Key, Event, Outbox Message), §9.1, §11.3, §12.1, §12.2, §12.6, §13.1–13.3.

### Decisions for M1

| # | Decision | Why |
|---|---|---|
| D1 | **Problem `type` URIs point to `docs/errors.md` in this repo**, not `docs.outbox.dev` | The project owns no domain ($0 rule), and an RFC 9457 `type` should be a URI we control. A GitHub URL is real, dereferenceable and free. The design's example changes (revision row). |
| D2 | **TypeID is implemented in-house** as a pure function, tested against the spec's official test vectors | `typeid-js` was last published in February 2025. The encoding is a small, fixed algorithm (base32 of 128 bits) with official valid/invalid vectors, which makes it a good fit for a pure, unit-tested function, and saves a stale runtime dependency. |
| D3 | **A small Zod validation pipe in the server**, not `nestjs-zod` | It's about 20 lines, uses the schemas from `packages/contracts` directly, and outputs our problem+json format. One less dependency between us and NestJS 12 ESM. |
| D4 | **Columns arrive with their first user** (P5, as for `organizations`) | `events.dispatched_at` and `fanout_count`, and the outbox relay columns (`processed_at`, `available_at`, `relay_attempts`, `last_error`, plus its partial index), are written only by the relay, so they arrive in M2. `traceparent` arrives with tracing (M6). `api_keys.created_by_user_id` arrives with users (M5). |
| D5 | **API keys are created with a CLI**, not an API | The design gives key management to dashboard admins (session auth, M5), and a key must never be able to mint keys. Until then, `pnpm api-key:create` prints a key once. The seed can't reprint a key's plaintext, so the seed doesn't create keys. |
| D6 | **Rate limits come from config, the same for every organization** | Per-organization overrides (`organizations.max_events_per_minute`) only matter for hosted-demo quotas (M7). |
| D7 | **Malformed or wrong-prefix IDs return 404**, like a cross-tenant ID | A single "not found" answer reveals nothing about which IDs exist. |

**New runtime dependencies (asked for here, installed in their task):** `rate-limiter-flexible` and `ioredis` for M1.7. Both are long-maintained, with releases in December 2026; exact versions are pinned when installed. Nothing else is needed: TypeID, base62 and canonical JSON are in-house pure functions, and hashing uses `node:crypto`.

### Tasks

#### M1.1: Error model, request IDs and `/v1` conventions · `Done` (2026-12-08)
- **Scope:**
  - A global exception filter that turns every error into RFC 9457 `application/problem+json` with a stable `code` and the `request_id`.
  - Unknown errors return a generic 500 that never leaks internal messages; the details are logged with the request ID.
  - A typed error catalogue in code, mirrored in `docs/errors.md`.
  - Request IDs: accept a well-formed inbound `x-request-id` (at most 128 safe characters), otherwise generate `req_<uuid>`; echo it in the response header and include it in every log line.
  - Fastify `bodyLimit` of 256 KiB, returning 413 `payload_too_large`. Malformed JSON returns 400 `malformed_json`, an unsupported content type 415, and unknown routes 404 `not_found`.
  - `/v1` route prefix convention.
- **Out of scope:** any real `/v1` endpoint (M1.4); authentication (M1.2).
- **Acceptance criteria:**
  - Every error path above returns problem+json with the right status and `code`, and its `request_id` matches the `x-request-id` header. Tested with `inject()`, using a test-only controller. ✅
  - A thrown `Error('secret detail')` returns a 500 whose body doesn't contain the message. ✅
  - An inbound `x-request-id` with bad characters or excess length is replaced, not echoed. ✅

#### M1.2: API keys and the authentication guard · `Done` (2026-12-08)
- **Scope:**
  - Migration: an `api_keys` table with `id`, `organization_id` (FK), `name`, `lookup_prefix` (unique), `key_hash bytea`, `scopes text[]` (CHECK: known scopes only), `created_at`, `expires_at`, `revoked_at`, `last_used_at`, and `UNIQUE (organization_id, id)` as the composite-FK target.
  - Pure functions: key generation in the form `obx_sk_<8-char lookup>_<32-char base62>`, using `crypto.randomBytes` with rejection sampling so there's no modulo bias; `HMAC-SHA256(pepper, key)`; format parsing.
  - New required config `OUTBOX_API_KEY_PEPPER` (at least 32 bytes). Production refuses the documented development value.
  - `ApiKeyGuard` and a `@RequireScopes()` decorator. The guard parses `Authorization: Bearer`, looks the key up by prefix, and compares with `timingSafeEqual`. It rejects revoked or expired keys, returning 401 `invalid_credentials` (one code, so a caller can't enumerate keys) with `WWW-Authenticate: Bearer`, and 403 `insufficient_scope` for a missing scope. It attaches the `AuthContext { organizationId, apiKeyId, scopes }` taken from the key, never from the request.
  - `last_used_at` is written at most once per minute per key (an in-process throttle plus a conditional `UPDATE`).
  - `pnpm api-key:create --org <slug> --name <name> --scopes <list>` prints the key once.
  - Prisma is wired into the server for the first time, through `createPrismaClient(PG_POOL)`.
  - The Docker image now builds and ships `@outbox/db`.
- **Acceptance criteria:**
  - Real-database tests for: a valid key; a missing header; a malformed header; the right prefix with the wrong secret; a revoked key; an expired key (each 401); a missing scope (403); and the organization being resolved from the key.
  - The key never appears in logs. The plaintext exists only in the CLI's one-time output.
  - Generation property tests: format regex, alphabet, and uniqueness over 10,000 keys.
  - The server image still builds, starts and passes `/readyz`.

#### M1.3: `events` and `outbox_messages` tables · `Done` (2026-12-08)
- **Scope:**
  - Migration for `events`: `id`, `organization_id`, `event_type` (CHECK against the §7.3 regex), `payload jsonb`, `payload_bytes` (CHECK ≤ 262144), `idempotency_key` (CHECK 1–255 characters), `request_hash bytea`, `api_key_id`, `occurred_at`, `created_at`.
    - Composite FK `(organization_id, api_key_id) → api_keys (organization_id, id)`.
    - Partial `UNIQUE (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.
    - Index `(organization_id, created_at DESC, id DESC)`, plus `UNIQUE (organization_id, id)` for later composite FKs.
  - Migration for `outbox_messages`: `id bigint GENERATED ALWAYS AS IDENTITY`, `kind` (CHECK `'event.created'`), `organization_id`, `aggregate_id`, `created_at`, with composite FK `(organization_id, aggregate_id) → events`.
- **Acceptance criteria:** real-database tests show that the database itself rejects:
  - an invalid event type;
  - an oversized `payload_bytes`;
  - a duplicate `(organization, idempotency_key)`, while the same key in another organization is allowed;
  - an event whose `api_key_id` belongs to another organization (composite FK);
  - an outbox row pointing at another organization's event.

#### M1.4: `POST /v1/events` · `Done` (2026-12-08)
- **Scope:**
  - Create `packages/contracts` with Zod schemas for the ingest request and response, the event-type rule, and the problem shape.
  - Server-side Zod pipe (D3).
  - TypeID in-house (D2), tested against the official vectors, so public IDs are `evt_…`.
  - Payload rules: `data` must be a JSON object of at most 256 KiB (measured as serialized UTF-8 bytes), with nesting no deeper than 32 levels.
  - Hand-written SQL `ingestEvent()` in `packages/db`: one transaction that inserts the event and then its outbox row (§9.1).
  - The response is 202 with a `Location` header and the §13.3 body. Requires the `events:write` scope.
- **Acceptance criteria:**
  - A 202 response leaves exactly one event and one outbox row, and both rows show the **same `xmin`** (the ID of the transaction that wrote them), which proves they were written in one transaction.
  - **Atomicity:** with a fault injected after the event insert, neither row exists afterwards.
  - Validation errors return 400 problem+json with `errors[].path`. An oversized body returns 413, and an over-deep payload returns 400.

#### M1.5: Ingestion idempotency · `Done` (2026-12-08)
- **Scope:**
  - An `Idempotency-Key` header of 1–255 printable ASCII characters.
  - `request_hash` = SHA-256 of a canonical JSON form of `{type, data, occurred_at}` (sorted keys; a pure function).
  - On a conflict, load the existing event:
    - same hash: 200, the original body and `Idempotent-Replayed: true`;
    - different hash: 422 `idempotency_key_reused`.
  - Keys are scoped per organization.
- **Acceptance criteria:**
  - **Concurrency:** 50 parallel requests with the same key create exactly one event and one outbox row. Every response carries the same event ID: exactly one 202 and 49 replayed 200s.
  - The same key with a different body returns 422.
  - The same key used by two organizations creates two independent events.
  - Canonicalization: key order and whitespace don't change the hash.

#### M1.6: `GET /v1/events` and `GET /v1/events/{id}` · `Done` (2026-12-08)
- **Scope:**
  - Keyset pagination on `(created_at DESC, id DESC)` with an opaque cursor.
    - **The cursor carries Postgres's full-microsecond timestamp.** A JavaScript `Date` has only millisecond precision, so a millisecond cursor would skip or repeat rows created within the same millisecond.
  - `limit` from 1 to 100 (default 50), plus the `type`, `created_after` and `created_before` filters.
  - The detail endpoint returns the payload; the delivery summary is added in M2 as a new field, which doesn't break the contract.
  - Requires the `events:read` scope. Every query is filtered by the guard's `organizationId`.
- **Acceptance criteria:**
  - Paging through N events created within the same millisecond returns each event exactly once.
  - A malformed or tampered cursor returns 400 `invalid_cursor`.
  - Organization B gets 404 for organization A's event ID and never sees A's events in a list. Malformed IDs also return 404.

#### M1.7: Ingestion rate limiting · `Done` (2026-12-08)
- **Scope:**
  - Pin `rate-limiter-flexible` and `ioredis`.
  - Per-key and per-organization limits on `POST /v1/events`, set by config (D6).
  - Redis client with `enableOfflineQueue: false` and a short command timeout. `insuranceLimiter`, an in-memory per-process limiter, takes over when Redis fails (design §12.6: ingestion must not depend on Redis).
  - 429 problem+json with `Retry-After` and `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`.
  - New config `REDIS_URL`.
  - `/readyz` starts reporting `checks.redis` without making it required.
- **Acceptance criteria** (Testcontainers Redis):
  - Exceeding the limit returns 429 with those headers.
  - With Redis stopped, ingestion keeps working, still bounded by the in-memory limiter, and no request waits on Redis longer than the command timeout.
  - `/readyz` stays 200 and shows `redis: down`.

#### M1.8: Milestone exit: tenant isolation, README quickstart · `Done` (2026-12-09)
- **Scope:**
  - A cross-tenant test matrix over every M1 route.
  - A README quickstart: `infra:up` → migrate → seed → create an API key → `curl` an event → list it.
  - Exit evidence recorded here.
- **Acceptance criteria:** the M1 exit criteria above, demonstrated by tests and a scripted quickstart run. ✅

**M1 exit evidence:**

| Exit criterion | Evidence |
|---|---|
| Concurrent idempotency | M1.5: 50 parallel requests with one key create exactly one event and one outbox row; one 202 and 49 replayed 200s, all with the same ID |
| Atomicity | M1.4: event and outbox rows share one `xmin`; with a fault injected after the event insert, neither row exists |
| A second organization can't read the first's events | M1.8: the cross-tenant matrix (8 tests) covers every registered route and fails when any new route lacks a case. Mutation checks: removing the organization filter from either read query fails it |
| A producer can submit and read events | M1.8: the README quickstart, run step by step on a clean `.env` |

### Dependency order

```mermaid
flowchart LR
    A[M1.1 Errors] --> B[M1.2 API keys]
    B --> C[M1.3 Tables]
    C --> D[M1.4 POST /v1/events]
    D --> E[M1.5 Idempotency]
    D --> F[M1.6 GET events]
    D --> G[M1.7 Rate limiting]
    E --> H[M1.8 Exit]
    F --> H
    G --> H
```

## Later milestones

M2–M7 are defined in [outbox_pipeline.md §18.2](outbox_pipeline.md).

---

## Progress log

Newest first. Each entry: date, task, outcome, evidence (commands and results), follow-ups.

- **2026-12-08: M1.8 done (committed 2026-12-09). M1 complete.**
  - **Cross-tenant matrix (`apps/server/src/cross-tenant.integration.test.ts`, 8 tests).** Organization B, with a fully scoped key of its own, aims every route at organization A's data:
    - `GET /v1/events/:id` on A's events returns a 404 identical (apart from `request_id`) to the one for an ID that never existed, and A can still read them;
    - `GET /v1/events` never lists A's events, filtering by A's unique event type returns an empty page, and A's `next_cursor` replayed by B moves only through B's events;
    - `POST /v1/events` with A's `Idempotency-Key` and body creates a new event in B (202, not a replay), and its `Location` is a 404 for A;
    - an `organization_id` in the body is rejected with 400, and neither organization's event count changes.
  - **The matrix can't silently fall behind.** The first test records every route Fastify registers and requires each to be either public (`/healthz`, `/readyz`) or in the matrix.
  - **Mutation checks, all reverted:** removing the organization filter from `getEvent()` failed 2 matrix tests; from `listEvents()`, 3.
  - **A test-infrastructure bug, found by those checks:** the first time, both mutations passed, because server tests loaded `@outbox/db` from its `dist/` rather than from source. `pnpm test` was safe because Turborepo builds first, but a direct `vitest run` tested stale code. The server's Vitest config now resolves the `@outbox/source` condition, recorded as an amendment to ADR-0004. Only the global setup, which is test harness code, still loads `dist/`. Rechecked with a current `dist/` and only the source mutated: `@outbox/db` and `@outbox/contracts` mutations each fail tests.
  - **README:** what Outbox is, an honest status (nothing is delivered to endpoints until M2/M3), the quickstart, development commands, layout and stack.
  - **Quickstart, run as written:** `.env` from `.env.example` → `pnpm infra:up` → `pnpm db:migrate` ("No pending migrations to apply." on this machine) → `pnpm db:seed` → `pnpm api-key:create` (key printed once) → `pnpm dev` (ready in about 3 s, `{postgres: up, redis: up}`) → POST 202 with `Location` and `RateLimit-*` headers → the same POST again 200 with `idempotent-replayed: true` and the same ID → list and detail return it → no key returns 401 problem+json. Then the server and containers were stopped, and the temporary `.env` was removed.

  Evidence: `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm build` exit 0. `pnpm test`: contracts 69, db 50, server 268 (387 in total), all passing.

- **2026-12-08: M1.7 done.** Ingestion rate limiting.
  - **New dependencies, pinned:**
    - `ioredis` 6.1.1. BullMQ 6 accepts `ioredis >= 5` as its peer, so M2 needs no second Redis client.
    - `rate-limiter-flexible` 11.7.1, which has no dependencies.
    - `testcontainers` 12.2.2, as a server dev dependency.
  - **`RedisModule`:** the one connection per process. It fails fast (`enableOfflineQueue: false`, `commandTimeout` 500 ms) and reconnects in the background. Logging records the transition to down and back, not every reconnect attempt. On shutdown it sends `QUIT` if connected and disconnects otherwise.
  - **`IngestRateLimitInterceptor` on `POST /v1/events`:**
    - per-key (default 300/minute) and per-organization (default 600/minute) limits, from config;
    - Redis counters keyed by UUIDs only, with `insuranceLimiter` (in memory, per process) when Redis is down;
    - runs after auth and before body validation, so invalid requests count too;
    - `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` on every response, showing the tighter limit; `Retry-After` only on the 429 (`rate_limited`, a new documented code).
  - **New config:** `REDIS_URL` (required, `redis://` or `rediss://`, never echoed) and the two limits.
  - **`/readyz`:** reports `checks.redis` and stays ready without it.
  - Design v0.2.4 records the fixed-window deviation.

  Evidence:
  - Config tests (11 new): required, both schemes, a URL with a password not echoed, limit parsing and rejections.
  - **Real Redis and Postgres (6 tests):**
    - remaining goes 2/1/0, then 429 with `Retry-After` between 1 and 60 and no `Retry-After` on 202s;
    - the organization limit across 2 keys (the 429 reports limit 5);
    - organizations are independent;
    - 3 invalid bodies use up the key, so the next valid request gets 429;
    - Redis holds only `rl:ingest:(key|org):<uuid>` and no `obx_sk_`;
    - **with the Redis container stopped mid-test: 202, 202, 202, then 429 (the in-memory fallback, same limits), the slowest request under 500 ms, and `/readyz` returns 200 `{postgres: up, redis: down}`.**
  - The existing ingest and idempotency tests run with Redis unreachable (test config), so they're an ongoing check that ingestion doesn't need Redis.
  - **Test infrastructure, after the developer reported about 5 GB in Docker's WSL VM during test runs:** every server integration file had started its own Postgres container, up to 6 at once plus the database package's 2 and Redis.
    - Server tests now share **one** migrated Postgres from a Vitest global setup.
    - Files use `uniqueSlug()` and scope their counts to their own organizations, so parallel files can't disturb each other. Two count queries were scoped as part of this.
    - Bound: 2 Postgres (database package) + 1 Postgres + 1 Redis (server), plus Testcontainers' cleanup container. Peak observed by 1-second sampling across two full runs: 3.
  - **A flaky test, fixed in the test:** the countdown test failed once under load. It started counting before the app's Redis connection was ready, and until then the limiter (correctly) uses its in-memory fallback, whose counts differ. The test now waits for Redis to be `ready`. Two full runs afterwards: 379/379 each time.
  - **Mutation checks, both reverted:**
    - removing the fallback failed the outage test;
    - making readiness require Redis failed 2 readiness tests.
  - **End to end, containerized stack (per-key limit 3 for the run, defaults restored after):**
    - 202 with remaining 2/1/0, then 429 with `retry-after: 60`;
    - Redis held only `rl:ingest:key:<uuid>` and `rl:ingest:org:<uuid>`;
    - `docker compose stop redis`: a POST still returned 202, and `/readyz` returned 200 `{redis: down}`;
    - `start`: `{redis: up}`, with exactly one "unavailable" and one "available again" log line.

- **2026-12-08: Tooling fix, live types for workspace packages** ([ADR-0004](adr/0004-live-types-for-workspace-packages.md)).
  - **The trigger:** after M1.6, the developer's editor showed 4 ESLint errors in `cursor.ts` ("`.createdAtMicros` on a type that cannot be resolved"), while `pnpm lint` was clean.
  - **The cause:** types from `@outbox/db` were read from `dist/`, which the mutation checks had rebuilt under the running ESLint server. The same root cause produced M0.6's CI lint failure.
  - **The fix:** packages export source under an `@outbox/source` condition that `tsconfig.base.json` enables. Runtime still loads `dist/`. The server's production build sets `customConditions: []`. `pnpm lint` dropped its pre-build.

  Evidence:
  - With **every `dist/` deleted**, `pnpm --filter @outbox/server typecheck` and `eslint .` both exit 0.
  - `pnpm build`: 3/3 tasks, and no other package's files in `apps/server/dist`.
  - `pnpm test`: contracts 69, database 50, server 245, all passing.
  - The Docker image builds; `/readyz` returns 200 and `GET /v1/events` without a key returns 401.
  - The editor needs a one-time "ESLint: Restart ESLint Server" to drop its cached view.

- **2026-12-08: M1.6 Done** (reviewed by the developer). `GET /v1/events` and `GET /v1/events/{id}` (`events:read`).
  - **List:** newest first; summaries **without `data`** (a page of 100 could otherwise be about 25 MB); `limit` 1–100, default 50; `type`; a half-open `created_after` (inclusive) / `created_before` (exclusive) window. Unknown query parameters return 400. One extra row is fetched, so there's no count query, and `next_cursor` is null on the last page even when that page is exactly full.
  - **Cursor:** base64url of the last row's **exact Postgres microseconds** plus its ID. The SQL compares `(created_at, id) < (epoch + µs, id)` using the `(organization_id, created_at DESC, id DESC)` index. It isn't signed, because queries are always organization-scoped, so editing a cursor can only move within your own data. A malformed cursor returns 400 `invalid_cursor` (new code, documented).
  - **Detail** includes `data`. A malformed ID, another prefix, a raw UUID, another organization's event and a missing event all return the same 404.
  - The SQL (`listEvents`, `getEvent`) is in `packages/db`.

  Evidence:
  - **SQL (4 tests, real Postgres):**
    - 10 events with an **identical** `created_at`, paged 3 at a time, each returned exactly once, tie broken by `id` descending;
    - 4 events **1 µs apart within one millisecond**, paged 1 at a time, returned in exact order, and the cursor value checked to the microsecond;
    - the type plus half-open window filter;
    - another organization sees nothing.
  - **HTTP (17 tests, real Postgres):**
    - summaries without `data`; the detail round-trips a POSTed ID;
    - 7 same-timestamp events at limit 3 give pages 3/3/1 with cursors present, present, null; exactly 7 at limit 7 gives `next_cursor` null;
    - filters;
    - 2 invalid cursors return 400 `invalid_cursor`;
    - 4 invalid queries return 400 with the right paths;
    - **tenant isolation:** organization A never lists B's events, and **A's 404 for B's event is byte-identical (apart from `request_id`) to a missing event's 404**;
    - 3 malformed or foreign IDs return 404;
    - a write-only key returns 403.
  - Cursor unit tests (8).
  - **Mutation checks (all failed the intended tests, then reverted):**
    - a millisecond-truncated cursor failed both precision tests;
    - dropping the `id` tiebreak failed the shared-timestamp test;
    - removing the organization filter from `getEvent` failed the cross-tenant 404 test.
  - **End to end, containerized stack:** a CLI key; 3 POSTs; `limit=2` paged 2 + 2 with a final `next_cursor: null` (the demo organization has 4 events); the detail has `data`; a garbage cursor returns 400.

- **2026-12-08: M1.5 Done.** Ingestion idempotency (design §9.1, §11.3).
  - **The header:** `Idempotency-Key` is 1–255 visible ASCII characters. Anything else, or a header sent twice, returns 400 with the path `headers.idempotency-key`.
  - **`request_hash`:** SHA-256 of canonical JSON (keys sorted at every level, no whitespace, array order kept) of `{type, data, occurred_at}`. `occurred_at` is normalized first, so `…30Z`, `…30.000Z` and `…+05:30` for the same instant hash equal.
  - **On a conflict,** `findEventByIdempotencyKey()` (organization-scoped SQL) loads the original:
    - same hash: **200** with the original body, `Location` and `Idempotent-Replayed: true`;
    - different hash: **422 `idempotency_key_reused`** (new error code, documented).
  - Keys are scoped per organization; any of the organization's API keys can replay.

  Evidence:
  - **Unit tests (21):** canonical JSON (key order, whitespace, array order kept, JSON escaping, code-unit key order); the hash changes with type, value, an extra field, or `occurred_at` present versus absent; equal for equivalent `occurred_at` spellings; header accepted/rejected cases.
  - **SQL:** the lookup finds the key's event only within its own organization.
  - **HTTP against real Postgres (9 tests):**
    - a retry returns 200 with an identical body and `Location`, and `Idempotent-Replayed` only on the replay;
    - reordered keys with different whitespace replay;
    - a different body returns 422 and writes nothing;
    - the same key in two organizations creates 2 independent events;
    - the same organization with a different API key replays;
    - **50 parallel identical requests: exactly one 202 and 49 replayed 200s, a single event ID, and 1 event + 1 outbox row in the database**, with a 32-byte stored hash;
    - without a key, identical requests create separate events;
    - a malformed key returns 400.
  - **Mutation checks, reverted:**
    - skipping the hash comparison failed the 422 test;
    - hashing raw JSON instead of canonical failed the reorder test.

- **2026-12-08: M1.4 Done.** `POST /v1/events` (api role only).
  - **New `packages/contracts`:**
    - the ingest request schema: strict, so unknown fields return 400; the event-type regex; `data` must be a JSON object; `occurred_at` must be ISO with an offset;
    - the response type;
    - the in-house TypeID (M1-D2), tested against the spec's official vectors, which are vendored with attribution (Apache-2.0).
  - **Server:** a Zod validation pipe that reports one error per field, at that field's path (M1-D3). Payload rules: re-serialized `data` at most 256 KiB (413), nesting at most 32 levels, depth computed without recursion.
  - **`packages/db`:** `ingestEvent()` (hand-written SQL, design §9.1) runs on the new `withTransaction()` helper.
  - **The response:** 202, a `Location` header and the §13.3 body. Organization and API key come from the credential.

  Found while building:
  - **A real crash bug, in code that predates M1.4.** A *checked-out* `pg` client whose connection dies emits `'error'`. The M0.3 listener covers only idle clients, so a Postgres restart during an ingest transaction would have **crashed the server**.
    - Found by a new test that kills the transaction's backend from another session.
    - Fixed in `withTransaction()`, which every hand-written transaction will use: it acknowledges the event (the rejected query already reports the failure) and destroys the connection if `ROLLBACK` fails.
    - The kill test is the regression test. Without the listener, Vitest exits 1 with an unhandled error; with it, 0.
  - One test was wrong, not the code. A 440 KB re-serialized payload correctly threw before my assertion ran. It was rewritten to state the real behaviour: a small raw body whose serialization exceeds the limit returns 413.
  - Zod's "expected record" message for a non-object `data` became "must be a JSON object".

  Evidence:
  - `packages/contracts` (2 files, 63 tests): every valid TypeID vector encoded and decoded, every invalid one rejected, 1,000 random round trips, prefix mismatch returns undefined; schema cases for type, data, occurred_at and unknown fields.
  - **`packages/db` ingest (6 tests, real Postgres):**
    - the event and outbox rows have **equal `xmin`**, so one transaction wrote both;
    - the payload is stored as given;
    - **an injected fault between the inserts leaves 0/0 rows**;
    - **a killed backend leaves 0/0 rows** and the pool recovers;
    - a repeated key returns `created:false` without writing;
    - **20 concurrent requests with the same key create exactly 1 event and 1 outbox row.**
  - **Server endpoint (13 tests, real Postgres):**
    - 202 with the body, `Location`, an `evt_` ID, and the row's organization, key, payload, `payload_bytes`, `occurred_at` and same-transaction flag all checked;
    - 400 with exact error paths for 5 invalid bodies;
    - nesting of 33 levels returns 400, more than 256 KiB returns 413, a read-only key returns 403, no key returns 401;
    - rejected requests write nothing;
    - the route isn't mounted in a worker-only process (404).
  - Payload and pipe unit tests (16), including 100,000-level nesting without a stack overflow and size exactly at the limit versus 1 byte over.
  - **Mutation checks, both reverted byte-for-byte:**
    - removing `BEGIN`/`COMMIT` failed the same-xmin, fault and kill tests;
    - skipping the outbox insert failed the endpoint test.
  - **End to end, containerized stack:**
    - a key created with `pnpm api-key:create`, then `curl POST /v1/events` returned 202 with `evt_01m9afzv…`, `Location` and the echoed `x-request-id: e2e-m14-1`;
    - the database row has the right payload, the same transaction for both rows, and the CLI's key;
    - an invalid body returned field errors;
    - the request's log line has `authorization: [REDACTED]` and contains no payload.

- **2026-12-08: M1.3 Done.** `events` and `outbox_messages` tables. Migrations `…_events_and_outbox` and `…_fix_events_request_hash_check`.
  - **`events`:**
    - CHECKs for the event-type regex (at most 200 characters), an object payload, `payload_bytes` between 2 and 262,144, a key of 1–255 characters, and a 32-byte hash required whenever a key is set.
    - The composite FK `(organization_id, api_key_id) → api_keys` keeps an event's key in its own organization.
    - `UNIQUE (organization_id, idempotency_key)`, plus `UNIQUE (organization_id, id)` and a `(organization_id, created_at DESC, id DESC)` index for listing.
  - **`outbox_messages`:** `id` is `GENERATED ALWAYS AS IDENTITY`, as the design specifies (Prisma's default would have been `BIGSERIAL`). A CHECK restricts `kind`. The composite FK `(organization_id, aggregate_id) → events` has `ON DELETE CASCADE`.

  Decisions:
  - **The idempotency unique constraint is a plain `UNIQUE`, not the design's partial one.** Postgres treats NULLs as distinct, so it behaves identically: events without a key never conflict. Prisma models it natively, so there's no drift, and `ON CONFLICT (organization_id, idempotency_key)` works.
  - **`request_hash` is nullable.** It's required only with a key, which M1.5 adds.

  Found while building:
  - **A real bug, caught by the new test.** The first `events_request_hash_check` was `idempotency_key IS NULL OR octet_length(request_hash) = 32`. With a key and no hash, `octet_length(NULL)` is NULL, so the CHECK result is NULL, which Postgres counts as **satisfied**.
    - The migration had already been applied to the dev database, so per CLAUDE.md it was **fixed in a new migration** rather than edited.
    - The fix adds an explicit `request_hash IS NOT NULL`.
    - The other CHECKs were audited for the same trap. All are on `NOT NULL` columns or have an explicit `IS NOT NULL`, except the optional `idempotency_key`, where NULL passing is intended.
  - A shell quoting slip dropped a word from a schema doc comment; it was caught by reviewing the file and fixed.

  Evidence:
  - Both migrations applied to the dev database. `prisma migrate diff --exit-code` reports "No difference detected", including for the identity column.
  - **`packages/db` tests (4 files, 39 tests; 20 of them new constraint tests):**
    - a valid event plus outbox row;
    - 5 malformed event types rejected (`23514`), five segments accepted;
    - `payload_bytes` 262,145 rejected; 4 non-object payloads rejected;
    - a key without a hash rejected (the regression test; it failed before the fix);
    - a duplicate key within one organization rejected (`23505`), the same key in another organization allowed, and unlimited events without a key;
    - another organization's API key rejected (`23503`, the composite FK);
    - an outbox row pointing at another organization's event rejected (`23503`);
    - an unknown `kind` rejected;
    - an explicit outbox ID rejected (`428C9`, GENERATED ALWAYS).
  - The migration test counts folders, so it covers all four migrations.

- **2026-12-08: M1.2 Done.** API keys and authentication are in place.
  - **Migration `api_keys`:** CHECK constraints for known scopes, non-empty scopes, prefix format, a 32-byte hash and the name length. `UNIQUE (organization_id, id)` is the target for later composite FKs.
  - **Pure key functions:** generation with rejection sampling, parsing, `HMAC-SHA256(pepper)`.
  - **`OUTBOX_API_KEY_PEPPER`:** required, at least 32 bytes; production refuses the public development value.
  - **Auth:** a global, deny-by-default `ApiKeyGuard` with `@RequireScopes()`, `@Public()` and `@Auth()`. A route with neither decorator fails closed with a 500. Every invalid key gets the same 401 `invalid_credentials` with `WWW-Authenticate: Bearer`, and an unknown prefix is compared against a dummy hash, so timing doesn't reveal which prefixes exist. A missing scope returns 403 `insufficient_scope`.
  - **`last_used_at`:** an in-process throttle with an injected `Clock`, plus a conditional `UPDATE` judged by the database clock.
  - **Keys are created from the command line** with `pnpm api-key:create`.
  - **Prisma** is now wired into the server through `PRISMA` (built from `PG_POOL`; disconnected before the pool on shutdown). `@outbox/db` is a runtime dependency, and the Docker image builds and ships it.

  Found while building:
  - Prisma's `Bytes` type needs a `Uint8Array` backed by a plain `ArrayBuffer`. A Node `Buffer` doesn't qualify under TypeScript 6's typed-array generics, so the 32 bytes are copied rather than cast.
  - `pnpm deploy --prod` would rerun the database package's `postinstall` (`prisma generate`) without the Prisma CLI. The image uses `--ignore-scripts`, because the client is already compiled into the package's `dist`.
  - The Compose stack is a local development environment with public credentials, so it now sets `NODE_ENV=development`. Otherwise the production image would correctly refuse the development pepper.
  - Three test files each built a full config by hand. They now share `src/testing/test-config.ts`, and the database package's migration test counts the migration folders instead of expecting exactly one.

  Evidence:
  - Migration applied to the dev database, and `prisma migrate diff --exit-code` reported "No difference detected", so the CHECK constraints don't cause drift.
  - **Tests:** server 11 files and database package 3, all passing.
    - Auth unit tests (24): format, 10,000 unique keys and prefixes, a uniformity check over 62 symbols, parse and Bearer edge cases, HMAC depends on key and pepper.
    - Throttle (2), with a fake clock.
    - Config (5 new): pepper required, at least 32 bytes, development value refused only in production, never echoed.
    - **Real Postgres (16):**
      - a valid key resolves its own organization, key ID and scopes, and organization B's key resolves to organization B;
      - a future expiry is accepted;
      - 401 for a missing header, the Basic scheme, a malformed key, an unknown prefix, the wrong secret, a revoked key and an expired key (expiry set relative to the database's `now()`);
      - identical `detail` for all invalid keys;
      - 403 with the missing scope named, including the multi-scope case;
      - 500 for a route with no auth policy;
      - only the HMAC is stored (the row's text doesn't contain the secret);
      - `last_used_at` is set once and unchanged by a second request.
  - **Mutation checks (each failed the intended tests, then reverted byte-for-byte):**
    - removing the active check: the revoked, expired and same-answer tests failed;
    - removing rejection sampling: the uniformity test failed;
    - letting undecorated routes through: the fail-closed test failed.
  - **CLI against the dev database:** the seed is idempotent. An unknown scope prints usage and exits 1, and an unknown organization prints a clear message and exits 1. A valid run printed the key once; the row holds the prefix, a 32-byte hash and `{events:write,events:read}`.
  - **Container:** the image builds with `@outbox/db`, is healthy and returns 200 from `/readyz`. Unknown routes return problem+json. A real Prisma query inside the image returned `organizations=1 api_keys=1`. Stopping exits 0.

- **2026-12-08: M1 planned; M1.1 Done.** M1 is broken into eight tasks with decisions D1–D7 (above).
  - **M1.1:** every error becomes RFC 9457 problem+json with a stable `code` (catalogue in `apps/server/src/http/errors.ts`, documented in `docs/errors.md`).
  - Request IDs are validated, echoed and shared with pino.
  - Fastify `bodyLimit` is 256 KiB.
  - `fastify` became a direct dependency, pinned to 5.12.8, the version `@nestjs/platform-fastify` already installs; this was needed to import its types.
  - Design v0.2.3: problem `type` URIs point to this repo.

  Found while building:
  - **Nest's Fastify adapter wraps Fastify's 4xx errors in an `HttpException`, with the original as `cause`.** The first version of the mapping looked only at the outer exception, so malformed JSON came back as `bad_request`. The unit tests had passed, because they used raw Fastify errors; the HTTP tests failed first and are the regression tests. The mapping now also checks `cause`, and unit tests cover the wrapped form.
  - `/readyz` used to throw `ServiceUnavailableException`, which the new filter would have turned into a problem+json 500. Health bodies are an orchestrator contract, so `/readyz` now sets 503 itself. Its existing tests still pass.
  - Unexpected errors are logged with only `name`, `message`, `code` and `stack`, not the whole error object, because pg errors carry `detail` and `where` fields that can contain row values.

  Evidence:
  - The server has 9 test files. `src/http` and `app.test.ts` together pass 58 tests, including:
    - unknown route 404, malformed and empty JSON 400, XML 415, a 256 KiB + overhead body 413 while one just under the limit is accepted, ApiError with field errors, and a 500 whose body doesn't contain the thrown message;
    - an inbound ID echoed in the header and the body, an unsafe 200-character ID replaced, a generated ID on 200 responses, and IDs unique per request;
    - unit tests for every mapping branch, including the Nest-wrapped Fastify errors.
  - Real server (`node dist/main.js`, `OUTBOX_ROLES=api`): `GET /v1/nope` with `x-request-id: manual-check-77` returned 404 `application/problem+json` with header and `request_id` both `manual-check-77`. The pino log line showed `req.id = manual-check-77` and status 404. `/readyz` returned 200.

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
