# Outbox: project instructions

Outbox is reliable webhook delivery infrastructure: producers submit events, and Outbox persists them, fans them out to subscribed endpoints, and delivers signed HTTP requests with retries, isolation, dead-lettering and replay. It is a portfolio project for software-engineering job applications, so correctness, clarity and honest claims matter more than feature count. The developer is also using it to learn professional engineering practice, so explain non-obvious decisions briefly.

## Where things live

| File | Purpose |
|---|---|
| [docs/outbox_pipeline.md](docs/outbox_pipeline.md) | Architecture and system guarantees: **the design source of truth** |
| [docs/implementation_plan.md](docs/implementation_plan.md) | Milestones, task breakdown, acceptance criteria and **verified** progress |
| `docs/adr/` | Architecture decision records for decisions made *after* the architecture freeze (the doc's §19 holds earlier decisions) |
| Git history | What actually changed |

Read the relevant design section before working on a component. If code and design disagree, or implementation exposes a flaw, stop, explain, and propose a change. Don't silently diverge. When a decision changes, update the design doc's revision table or add an ADR in the same change.

## Task workflow

Work one task from the implementation plan at a time:

1. **Inspect:** read the task, its design references, the relevant code and the git state.
2. **Propose:** files to change, approach, risks/edge cases, and tests. **Wait for approval** before implementing anything that adds a module, changes schema, changes an API contract, or touches pipeline/retry/lease semantics. Trivial, local changes can proceed directly.
3. **Implement** the smallest coherent change for *that task only*. No later-milestone features, no unrelated refactors, and no files or folders the task doesn't need.
4. **Verify:** run tests, typecheck and lint, and report the commands with their **actual** output.
5. **Self-review** the diff (`git diff`) for unintended changes, architecture violations, security issues and missing tests, and report any limitations.
6. **Track:** update `docs/implementation_plan.md` with evidence. Never mark a task done without verification output.

**Definition of done:** acceptance criteria met; tests, typecheck and lint pass; diff reviewed; docs updated; remaining limitations stated.

## How to work with me

- Give a recommendation with reasoning, not a long list of options. Push back when you disagree. When reviewing feedback, accept what is correct and say what you rejected and why.
- Never overclaim: no invented benchmark numbers, no "exactly-once", and no saying tests pass without running them.
- **The $0 rule:** no paid services, paid APIs, or anything that needs a credit card. Free-tier limits change, so verify them at the time of use.
- Dev machine: Windows (PowerShell / Git Bash). The repo path contains a space, so quote paths.

## Architecture invariants (never violate)

1. **PostgreSQL is the source of truth** for events, deliveries, attempts, schedules, leases and breaker state. Redis holds only job IDs, rate-limit counters and heartbeats. Everything in Redis must be reconstructible from Postgres.
2. **No transaction or row lock is held across network I/O** (Redis or HTTP). Claim in a short transaction → commit → do the I/O → confirm in a short transaction (§10.2.1).
3. The event row and its outbox row are written in **one transaction**.
4. Every non-atomic step is idempotent or re-derivable from Postgres. BullMQ job IDs are deterministic (`d_<deliveryUuid>_a<attempt>`). BullMQ settings: `attempts: 1`, `removeOnComplete: true`, `removeOnFail: true`. Retries are managed by the application.
5. State changes use conditional `UPDATE … WHERE status = …` and lease-token fencing under `READ COMMITTED`. Invariants are enforced by constraints and conditional writes, never by read-then-decide in application code.
6. Lease, schedule and expiry timestamps come from Postgres `now()`, never a worker's wall clock.
7. Every tenant-owned table has `organization_id` plus composite foreign keys. The organization comes from the credential, never from the URL or body. Cross-tenant access returns 404.
8. `delivery_attempts` is append-only (no updates; deletes only via retention).
9. Subscriber URLs and responses are untrusted. All outbound HTTP goes through the SSRF-guarded client: DNS pinning, IP-range blocking, redirects never followed, TLS verification always on.
10. Delivery is at-least-once. `webhook-id` (the event ID) stays the same across retries and replays. Signing follows the Standard Webhooks spec.

## Coding norms

- **TypeScript strict.** No `any` (use `unknown` and narrow it). Non-null assertions only with a comment explaining why.
- **Layout (§4.3):** pnpm workspaces + Turborepo; `apps/server` (one NestJS app with role entrypoints `api | dispatcher | worker`), `apps/dashboard`, `apps/chaos-receiver`, `packages/contracts`, `packages/db`, `packages/webhooks`. Create each one only when a task needs it.
- **NestJS:** one module per domain area. Controllers are thin; business logic lives in services. Modules talk only through exported services, never another module's repository. Constructor DI everywhere; no module-level mutable state.
- **Contracts:** Zod schemas in `packages/contracts`, shared with the dashboard and used to generate OpenAPI. Validate all external input at the boundary. Don't use class-validator.
- **Database:** Prisma handles schema, migrations and simple CRUD. Concurrency-critical queries (SKIP LOCKED, claim, finalize, fan-out, publication, sweeper) are hand-written SQL kept in `packages/db`, each with an integration test. Never edit a migration that has been applied. All SQL must stay PostgreSQL 17-compatible.
- **Tenancy in code:** repository methods for tenant tables take `organizationId` as a required parameter.
- **IDs:** UUIDv7 in the database (`uuid_generate_v7()`), TypeID with a prefix at the API boundary (`evt_`, `ep_`, `dlv_`, `key_`).
- **API style:** versioned `/v1`, JSON `snake_case`, keyset (cursor) pagination, RFC 9457 problem+json errors with a stable `code`. Never change an existing API contract silently.
- **Time:** inject a `Clock`; no `Date.now()` in business logic.
- **Pure functions** for response classification, backoff, signing and SSRF IP checks, each unit-tested.
- **Logging:** pino, structured, logging IDs rather than content. Never log secrets, API keys, `Authorization` headers, signatures, event payloads or subscriber response bodies.
- **Config:** validated at startup with Zod; fail fast. Dev-only flags (`OUTBOX_ALLOW_PRIVATE_TARGETS`, `OUTBOX_ALLOW_INSECURE_HTTP`, `OUTBOX_FAILPOINTS`) must refuse to start in production.
- **Naming:** TypeScript camelCase; DB and JSON snake_case.
- **Comments** explain *why*, especially concurrency and crash-safety reasoning, not *what*.
- **Dependencies:** mature, well-maintained libraries only. Ask before adding a new runtime dependency, and pin exact versions.

## Testing norms

- Every change ships with tests. Bug fixes start with a failing regression test.
- Locking and concurrency code is tested against real PostgreSQL and Redis (Testcontainers), never mocks.
- Any claim of crash safety needs a failpoint test plus the invariant checker (§15.4–15.5). Any concurrency feature needs a race test with parallel actors.
- No real sleeps: use test-tuned retry policies and an injected clock.
- The invariant checker's oracle is the scenario fixture, never the system's own current configuration.

## Git

- Work directly on `main`; no feature branches for now.
- Global rules apply: no co-author trailers, single-line commit subjects. Use conventional prefixes (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore:`).
- **Don't commit or push unless asked.** Stage explicit paths, never `git add .`. Never commit `.env` files or secrets.

## Commands

Toolchain versions and the reasons for them: [docs/adr/0001-toolchain-and-versions.md](docs/adr/0001-toolchain-and-versions.md).

| Command | What it does |
|---|---|
| `pnpm install` | Install dependencies. pnpm uses Node 26.14.0 from `devEngines` automatically, whatever the global Node version. |
| `pnpm lint` | ESLint (type-aware) over the whole repo, zero warnings allowed. Reads other packages' types from source (ADR-0004), so no build is needed first. |
| `pnpm typecheck` | `tsc --noEmit` in every package (Turborepo) |
| `pnpm format` / `pnpm format:check` | Prettier write / check (Markdown is excluded) |
| `pnpm build` / `pnpm test` | Per-package build / tests (Turborepo). Tests use **Vitest** (ADR-0002). |
| `pnpm dev` | Run the server from source with watch mode and readable logs. Needs `pnpm infra:up` and a `.env` with `DATABASE_URL` (copy `.env.example`). |
| `docker compose up --build` | The whole stack in containers: Postgres, Redis and the server with all roles on `127.0.0.1:3000` |
| `pnpm infra:up` | Only Postgres 17 + Redis 7, waiting until both are healthy. Needs Docker Desktop running. |
| `pnpm infra:down` / `pnpm infra:reset` | Stop everything, keeping data / stop and **delete all local data** |
| `pnpm db:migrate` | Apply pending migrations (`prisma migrate deploy`); a second run does nothing. Reads `DATABASE_URL`, or `DIRECT_DATABASE_URL` when set, from `.env`. |
| `pnpm db:migrate:dev` | Create a new migration from schema changes (`prisma migrate dev`). Never edit a migration that has been applied. |
| `pnpm db:seed` | Create the demo organization; safe to run repeatedly |
| `pnpm api-key:create --org demo --name <name> --scopes events:write,events:read` | Create an API key and print it **once**. Needs `DATABASE_URL` and `OUTBOX_API_KEY_PEPPER` (from `.env`). The only way to create keys until M5. |

- **CI** (`.github/workflows/ci.yml`) runs the same commands on every push to `main` and on pull requests: lint, format check, typecheck, build, test, plus a migration and schema-drift job. Third-party actions are pinned to commit SHAs. To upgrade one, resolve the new tag to its commit (peel annotated tags) and update the `# vX.Y.Z` comment too.
- Use pnpm, never npm, inside the repo. npm refuses to run there unless the global Node is 26.14.0. Run `npm view` from outside the repo.
- Local services listen on `127.0.0.1` only: Postgres on 5432 (`outbox`/`outbox`, database `outbox`) and Redis on 6379. Override them in `.env` (see `.env.example`).
- **API errors:** throw `ApiError(code, detail?, fieldErrors?)` from `apps/server/src/http/errors.ts`; never build error responses by hand. A new code goes in `ERROR_CATALOGUE` **and** gets a section in `docs/errors.md` (the problem `type` URI points there). API controllers use `@Controller('v1/<resource>')`; `/healthz` and `/readyz` stay outside `/v1` and keep their own bodies.
- **Workspace packages use live types (ADR-0004):** each exports `{ "@outbox/source": "./src/….ts", "default": "./dist/….js" }`; `tsconfig.base.json` enables that condition, and production `tsconfig.build.json` files set `customConditions: []`. The server's Vitest config resolves it too (`ssr.resolve.conditions`), so test files run current source, never a stale `dist/` (only the global setup still loads `@outbox/db`'s `dist/`). A new package or app must follow this. If the editor shows "type that cannot be resolved" for a workspace import while `pnpm lint` is clean, restart its ESLint server.
- **Redis is optional at runtime:** one `ioredis` client per process (`REDIS` token, `RedisModule`), set up to fail fast (no offline queue, 500 ms command timeout). Anything using Redis needs a fallback or must tolerate its absence; readiness never depends on it (invariant 1).
- **Hand-written transactions use `withTransaction(pool, work)` from `packages/db/src/sql/transaction.ts`**, never a bare `pool.connect()`. It handles the `'error'` a checked-out client emits when its connection dies, which would otherwise crash the process, and destroys broken connections. Request bodies are validated with `new ZodValidationPipe(schema)` using schemas from `@outbox/contracts`; public IDs use `encodeTypeId`/`uuidFromTypeId` from there too.
- **Auth is deny-by-default:** a global guard requires every route to declare `@RequireScopes(...)` (API key with those scopes) or `@Public()` (health only). Read the caller with `@Auth()`, whose `organizationId` comes from the key, never from the request. Time-dependent in-process logic takes the `CLOCK` token; expiry decisions use Postgres `now()`.
- The server is ESM (NestJS 12 ships only as ESM), so relative imports end in `.js`. Inject dependencies through explicit tokens (`@Inject(PG_POOL)`). Postgres access goes through the single `PG_POOL`; never create another pool (ADR-0002).
- Prisma is pinned to stable **7.10.1**; ignore the CLI's banner suggesting the 8.0 release candidate. Get a client only through `createPrismaClient(pool)` from `@outbox/db`. The generated client lives in `packages/db/src/generated/` (gitignored; recreated on install and build). See ADR-0003.
- Database tests use Testcontainers (PG17 and PG18), never the dev database, so Docker must be running for `pnpm test`. Server tests share **one** migrated Postgres from `apps/server/src/testing/global-setup.ts` (`inject('databaseUrl')`) to keep memory low. Each test file must create its own organizations with `uniqueSlug()` and scope every query and count to them, because files run in parallel against the same database. Other packages get a migrated container from `startMigratedPostgres()` in `@outbox/db/testing`; don't copy the helper.
- Vitest emits decorator metadata even when `emitDecoratorMetadata` is off, but the production `tsc` build doesn't. Never remove the decorator flags from `apps/server/tsconfig.json`; `di.test.ts` guards this (ADR-0002).
- A dependency that wants to run an install script fails `pnpm install` until it is allowed or denied in `pnpm-workspace.yaml` under `allowBuilds`. Ask before allowing one.
