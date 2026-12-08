# Outbox

Reliable webhook delivery infrastructure. A producer submits an event with one API call. Outbox stores it durably, fans it out to the subscribed endpoints, and delivers signed HTTP requests with retries, isolation, dead-lettering and replay.

The design rests on one rule: **PostgreSQL is the source of truth.** Redis only speeds things up, and losing it loses no work. The full design, including the failure analysis, is in [docs/outbox_pipeline.md](docs/outbox_pipeline.md).

## Status

Built milestone by milestone. Progress, with the test evidence for each task, is tracked in [docs/implementation_plan.md](docs/implementation_plan.md).

| Milestone | State |
|---|---|
| M0: Foundations (monorepo, server skeleton, database package, test harness, CI) | Done |
| M1: Ingestion and the transactional outbox | Done |
| M2 onward: fan-out, signed delivery, retries, circuit breaking, dashboard | Not started |

**What works today:**
- `POST /v1/events` stores each event and its outbox row in one transaction.
- Retries with an `Idempotency-Key` never create a duplicate. A retry gets the original response; reusing a key for a different body is refused.
- Events can be listed (keyset pagination) and read back.
- Ingestion is rate-limited per API key and per organization, and keeps working while Redis is down.
- Every organization's data is isolated: another organization's IDs return 404.

**Nothing is delivered to webhook endpoints yet.** Accepted events wait in the outbox until the relay and delivery engine arrive in M2 and M3.

## Quickstart

You need [Docker](https://docs.docker.com/get-docker/) (running), [pnpm](https://pnpm.io/installation) 12, and any recent Node.js to launch pnpm. pnpm downloads the project's pinned Node version (26.14.0) by itself. The commands below are for a POSIX shell; on Windows, use Git Bash or WSL.

```sh
pnpm install
cp .env.example .env    # local development values; .env is gitignored

pnpm infra:up           # Postgres 17 and Redis 7 in Docker, on 127.0.0.1
pnpm db:migrate         # apply the database migrations
pnpm db:seed            # create the "demo" organization
pnpm api-key:create --org demo --name quickstart --scopes events:write,events:read
```

The last command prints an API key once. Keep it in a variable:

```sh
export OUTBOX_API_KEY=obx_sk_...   # the key printed above
```

Start the server (it stays in the foreground; use a second terminal for the rest):

```sh
pnpm dev
```

Submit an event:

```sh
curl -i -X POST http://127.0.0.1:3000/v1/events \
  -H "Authorization: Bearer $OUTBOX_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-8812-created" \
  -d '{"type":"order.created","data":{"order_id":"8812","total_cents":4599}}'
```

The response is `202 Accepted`, with a `Location` header and the new event's ID (`evt_...`). Run the same command again: this time it's `200 OK` with `Idempotent-Replayed: true` and the same ID, and no second event exists.

Read your events back:

```sh
curl http://127.0.0.1:3000/v1/events -H "Authorization: Bearer $OUTBOX_API_KEY"
curl http://127.0.0.1:3000/v1/events/evt_... -H "Authorization: Bearer $OUTBOX_API_KEY"
```

When you're done, `pnpm infra:down` stops the containers and keeps the data; `pnpm infra:reset` deletes it.

Errors are returned as [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) `application/problem+json`, each with a stable `code` documented in [docs/errors.md](docs/errors.md).

To run the whole stack in containers instead (Postgres, Redis and the server on `127.0.0.1:3000`), use `docker compose up --build`. Run `pnpm db:migrate` and the other setup commands against it as above.

## Development

```sh
pnpm lint          # ESLint, type-aware, zero warnings
pnpm typecheck
pnpm test          # Vitest; integration tests start real Postgres and Redis with Testcontainers, so Docker must be running
pnpm build
```

The full command list, coding rules and architecture invariants are in [CLAUDE.md](CLAUDE.md). CI runs the same checks, plus a migration and schema-drift check, on every push to `main` and on pull requests.

## Repository layout

| Path | Contents |
|---|---|
| `apps/server` | NestJS app (Fastify). One image, run as `api`, `dispatcher` or `worker` roles |
| `packages/contracts` | Zod request/response schemas and TypeID encoding, shared with the future dashboard |
| `packages/db` | Prisma schema and migrations, plus the hand-written SQL for concurrency-critical queries |
| `docs/` | Design, implementation plan, error catalogue, and architecture decision records (`docs/adr/`) |

## Tech stack

TypeScript, NestJS on Fastify, PostgreSQL 17, Redis 7, Prisma (schema and migrations) alongside hand-written SQL, Zod, Vitest with Testcontainers, pnpm workspaces and Turborepo. The reasons for each choice are in the design doc (§4) and [docs/adr/](docs/adr/).
