# Outbox — Reliable Webhook Delivery Pipeline: Engineering Design

| | |
|---|---|
| **Status** | Draft v0.2: review findings incorporated; candidate for architecture freeze |
| **Date** | 2026-12-07 (v0.1: 2026-12-06) |
| **Scope** | Architecture, data model, reliability semantics, security, API, dashboard, testing, observability, deployment, milestones |
| **Audience** | Engineers implementing Outbox; reviewers evaluating its design |

> **Reading guide.** Sections 6, 9, 10 and 11 are the core of the design. They define how events move through the system and what happens when any part of it fails. Everything else supports those guarantees. §19.4 states exactly where each guarantee stops.

### Revision history

| Version | Change | Sections |
|---|---|---|
| v0.2.4 | Ingestion rate limiting counts per **fixed 60 s window** (what rate-limiter-flexible's Redis store provides), not a token bucket: up to 2× the limit can pass at a window edge, acceptable for abuse protection. Limits are per API key and per organization, from config; per-organization overrides come with hosted-demo quotas (M7). `/readyz` now reports `checks.redis` without depending on it. | §12.6, §13.2 |
| v0.2.3 | Problem `type` URIs point to `docs/errors.md` in the public repository instead of an unowned `docs.outbox.dev` domain ($0 rule: no purchased domain). Request IDs are `req_<uuid>`, or a safe client-supplied `x-request-id`. | §13.1 |
| v0.2.2 | Testing uses Vitest and Fastify `inject()` instead of Jest and Supertest: NestJS 12 ships only as ESM, and Jest's ESM support is still experimental (ADR-0002). | §4.1, §15.1 |
| v0.2.1 | Layout updated to match M0: shared TypeScript/ESLint config lives in root files instead of config packages (ADR-0001), and the Compose file is `compose.yaml` at the repo root rather than under `infra/compose/`. `infra/` keeps service config files. | §4.3 |
| v0.2 | **Scheduler no longer holds row locks across Redis calls.** Introduced the publication lease protocol (claim → commit → publish → confirm), used by every publisher, with crash analysis. | §6.2, §9.2, §10.2, §11.5 |
| v0.2 | **Partial Redis loss** is handled by a publication reconciler (overdue + job missing → republish). The epoch marker is now documented as detecting total loss only. Recovery targets restated. | §3, §10.4, §11.5 |
| v0.2 | Fixed: `removeOnFail` retention could block re-publication of a job's deterministic ID for an hour. Jobs are now removed on failure. | §7.4, §10.2, §10.3 |
| v0.2 | Fixed: fan-out prefix matching used `LIKE`, where `_` (legal in event types) is a wildcard. It now uses `starts_with()`. | §9.2 |
| v0.2 | In-flight cap documented as a **soft bound** (DB claims, not physical requests); added a pre-send lease check and a stale-worker test. Deferrals now persist `next_attempt_at`. All lease math uses the DB clock. | §10.3, §11.5, §15.2 |
| v0.2 | 3xx is now a **permanent** failure by default; `retry_client_errors` per-endpoint toggle covers 3xx and 4xx. | §11.1 |
| v0.2 | Circuit breaker defined under concurrent/out-of-order completions (completion order, generations, probe-only half-open). | §7.3, §11.4 |
| v0.2 | Dispatch-time fan-out is recorded (`matched_pattern`, `fanout_count`); the invariant checker uses scenario fixtures as an independent oracle. | §7.3, §9.2, §15.5 |
| v0.2 | Stored subscriber responses treated as sensitive data (allow-listed headers, size cap, per-endpoint opt-out). | §7.3, §12.7 |
| v0.2 | Milestones re-sequenced: core pipeline before human identity, but tenancy in the schema from M0; state machine built in layers; early debug explorer; demonstration script added. Hosted demo described as intermittent. PostgreSQL 17-compatible. | §17.2, §18, §19 |
| v0.1 | Initial draft | all |

---

## Table of Contents

1. [Project Overview and Problem Statement](#1-project-overview-and-problem-statement)
2. [Goals, Non-Goals, and Functional Requirements](#2-goals-non-goals-and-functional-requirements)
3. [Non-Functional Requirements and Reliability Targets](#3-non-functional-requirements-and-reliability-targets)
4. [Technology Stack and Architectural Rationale](#4-technology-stack-and-architectural-rationale)
5. [High-Level Architecture and Component Responsibilities](#5-high-level-architecture-and-component-responsibilities)
6. [End-to-End Ingestion and Delivery Pipeline](#6-end-to-end-ingestion-and-delivery-pipeline)
7. [Database Model and Entity Relationships](#7-database-model-and-entity-relationships)
8. [Event and Delivery State Machines](#8-event-and-delivery-state-machines)
9. [Transactional Outbox Implementation Strategy](#9-transactional-outbox-implementation-strategy)
10. [Queue and Worker Processing Strategy](#10-queue-and-worker-processing-strategy)
11. [Retry, Idempotency, Failure Isolation, and Recovery](#11-retry-idempotency-failure-isolation-and-recovery)
12. [Security Architecture](#12-security-architecture)
13. [REST API Contract Overview](#13-rest-api-contract-overview)
14. [Dashboard Design](#14-dashboard-design)
15. [Testing and Failure Simulation Strategy](#15-testing-and-failure-simulation-strategy)
16. [Observability and Performance Testing](#16-observability-and-performance-testing)
17. [Free-Tier Deployment Architecture and Limitations](#17-free-tier-deployment-architecture-and-limitations)
18. [Development Milestones and Dependencies](#18-development-milestones-and-dependencies)
19. [Architectural Trade-offs and Open Decisions](#19-architectural-trade-offs-and-open-decisions)
20. [Appendix: References](#20-appendix-references)

---

## 1. Project Overview and Problem Statement

Applications notify each other through webhooks: an e-commerce system emits `order.created`, `payment.completed` or `user.registered`, and external services react. The naive implementation is an HTTP POST inside the request handler that produced the event. That implementation fails in predictable ways:

| Failure mode | Consequence in a naive implementation |
|---|---|
| Destination is down or returns 5xx | Event is lost, or the producer blocks while retrying inline |
| Producer crashes after committing its DB write but before sending | Event is silently lost (the **dual-write problem**) |
| Producer sends, but crashes before recording success | Event is re-sent later, so the subscriber sees a **duplicate** |
| One endpoint is slow (10 s responses) | Threads/sockets are exhausted, so **all** subscribers are delayed |
| No attempt history | Nobody can answer "did customer X receive event Y, and what did their server say?" |
| Ad-hoc authentication | Subscribers cannot verify that a request came from the producer |

**Outbox** is an intermediary that takes this responsibility away from producers. A producer makes one authenticated, idempotent API call. Outbox then persists the event durably, determines the subscribed endpoints, and delivers asynchronously. Along the way it signs every request, retries with backoff, isolates failing endpoints, records every attempt, and offers inspection and replay through an API and a dashboard.

The engineering thesis of the project:

> **PostgreSQL is the single source of truth for every event, delivery and attempt. Redis/BullMQ is a disposable execution accelerator. Any Redis state can be lost at any moment, and the system reconstructs all pending work from PostgreSQL.**

---

## 2. Goals, Non-Goals, and Functional Requirements

### 2.1 Goals

1. **No lost events.** Once the ingestion API returns `202`, the event will be delivered to every matching endpoint, or reach an explicit, inspectable terminal state (`dead` or `cancelled`).
2. **At-least-once delivery** with stable identifiers that let subscribers deduplicate.
3. **Failure isolation.** A slow or dead endpoint must not delay other endpoints or other tenants.
4. **Full auditability.** Every attempt is recorded immutably, with request metadata, response status, a response excerpt, timing, and an error classification.
5. **Operator control.** Inspect, replay, rotate secrets, and disable endpoints from the API and the dashboard.
6. **Demonstrable correctness.** Automated failure-injection tests prove the guarantees, rather than just asserting them.

### 2.2 Non-Goals (initial release)

| Non-goal | Reason |
|---|---|
| Exactly-once delivery to arbitrary HTTP endpoints | Impossible without the receiver's cooperation (see §11.2). We provide the tools for receiver-side dedup instead. |
| Global or per-endpoint ordering guarantees | Conflicts with retries and isolation. See §11.6, which includes a sketch for a future opt-in mode. |
| Payload transformation or templating | Product scope creep; not a reliability concern |
| Billing, plans, usage invoicing | Explicitly out of scope |
| Multi-region, Kafka, Kubernetes, custom brokers | Not justified at portfolio scale (§19) |
| Inbound webhook receiving/proxying | A different product |
| Email/SMS notification channels | HTTP webhooks only |

### 2.3 Functional Requirements

| ID | Requirement | MVP |
|---|---|---|
| FR-1 | Producers submit events (`type`, JSON `data`) via an authenticated REST API with an optional `Idempotency-Key` | ✅ |
| FR-2 | Tenants register HTTPS endpoints with per-endpoint retry policy, timeout and concurrency settings | ✅ |
| FR-3 | Endpoints subscribe to event types: exact (`order.created`), prefix wildcard (`order.*`), or all (`*`) | ✅ |
| FR-4 | Each (event, endpoint) pair becomes one **delivery**, processed independently | ✅ |
| FR-5 | Each delivery request is signed with HMAC-SHA256 ([Standard Webhooks](https://www.standardwebhooks.com/) format) | ✅ |
| FR-6 | Failed deliveries retry with exponential backoff, jitter, and `Retry-After` support | ✅ |
| FR-7 | Exhausted deliveries move to a dead-letter state and can be replayed manually | ✅ |
| FR-8 | Endpoint-scoped circuit breaker and concurrency cap | ✅ |
| FR-9 | List/inspect events, deliveries and attempts with filters and cursor pagination | ✅ |
| FR-10 | API key management (create, list, revoke, scopes) | ✅ |
| FR-11 | Signing secret rotation with a grace period, during which requests carry both signatures | ✅ |
| FR-12 | Organizations with members and roles; dashboard login | ✅ |
| FR-13 | "Send test event" to an endpoint | ✅ |
| FR-14 | Bulk replay (e.g., "all dead deliveries for endpoint X since T") | Post-MVP |
| FR-15 | Automatic endpoint disabling after prolonged failure | ✅ (simple rule) |
| FR-16 | Opt-in ordered delivery per endpoint | Future |

---

## 3. Non-Functional Requirements and Reliability Targets

These are **design targets to be verified by the tests in §15–16**, not measured results.

| Category | Target | How verified |
|---|---|---|
| Durability | 0 acknowledged events lost across process crashes, Redis loss, and worker loss | Chaos suite + invariant checker (§15.5) |
| Durability (DB) | RPO = PostgreSQL backup/PITR window. Outbox cannot be more durable than its database. | Documented, not tested |
| Ingestion latency | p99 < 100 ms at nominal portfolio load on local Docker hardware | k6 ingestion scenario |
| Dispatch lag | p95 < 1 s from ingestion commit to delivery creation | `outbox_dispatch_lag_seconds` |
| First-attempt latency | p95 < 3 s from ingestion to first HTTP attempt start (healthy endpoint, no backlog) | `outbox_delivery_first_attempt_lag_seconds` |
| Isolation | A 100%-timing-out endpoint degrades healthy endpoints' first-attempt p95 by < 20 % | k6 isolation scenario |
| Ingestion independence | Ingestion stays available while Redis is down | Chaos test "Redis down" |
| Recovery (total Redis loss) | All due deliveries republished within 1 sweeper cycle + 1 scheduler cycle (≤ ~35 s) of detection | Chaos test "Redis FLUSHALL" |
| Recovery (partial Redis loss) | Every lost job republished ≤ ~65 s after its due time (30 s grace + sweeper + scheduler cycles) | Chaos test "delete individual job keys, epoch intact" |
| Lock discipline | No PostgreSQL transaction or row lock is held across a Redis or HTTP call | Code review rule + test: Redis paused mid-publish → no `idle in transaction` sessions, no blocked claims |
| Security | No outbound request can reach private/loopback/link-local/metadata addresses in hosted mode | SSRF test suite |
| Tenant isolation | No API call can read or mutate another organization's data | Cross-tenant test matrix |

**Availability model.** Single-region, single database. Process-level redundancy is possible (run N workers and N dispatchers), but database availability bounds overall availability. We say this explicitly rather than implying high availability we don't have.

---

## 4. Technology Stack and Architectural Rationale

### 4.1 Stack decisions

| Layer | Choice | Rationale / critique |
|---|---|---|
| Language/runtime | TypeScript on Node.js 22 LTS (or the current LTS at implementation time) | One language across server, dashboard and tooling. Webhook delivery is I/O-bound, which suits Node's async model. |
| Server framework | **NestJS** with the **Fastify adapter** | DI and modules give a clean modular monolith. Fastify has built-in body-size limits and lower overhead. Express is an acceptable fallback if a library requires it. |
| Validation & contracts | **Zod** (via `nestjs-zod`) in a shared `contracts` package | *Differs from the NestJS default (class-validator).* Zod schemas are shared with the Next.js dashboard and generate the OpenAPI spec, giving one source of truth for request/response shapes. |
| Database | **PostgreSQL 17-compatible** (runs unchanged on 18) | Transactions, row locks, `SKIP LOCKED`, partial indexes, `jsonb`. It is the source of truth. |
| ORM | **Prisma** for schema, migrations and CRUD; **raw SQL** (Prisma TypedSQL / `$queryRaw`) for hot paths | Prisma cannot express `FOR UPDATE SKIP LOCKED`, conditional state transitions with fencing, or `INSERT … SELECT … ON CONFLICT` fan-out. The concurrency-critical SQL is written by hand and tested directly. See §19 for the Kysely/Drizzle alternative. |
| Queue | **Redis 7 + BullMQ** | Distributes work across workers, handles short-horizon delays, and has a mature Node API. It is **not** the system of record (§10). |
| HTTP client | **undici** (Node's native HTTP engine) with a custom connector | Needed for SSRF-safe DNS pinning, strict timeouts, and response-size caps (§12.5). |
| Frontend | Next.js (App Router) + TypeScript + Tailwind + shadcn/ui + TanStack Query | Polling via `refetchInterval`. Server-side BFF route handlers for auth (§14.3). |
| Logging | pino (`nestjs-pino`) | Structured JSON, low overhead, built-in redaction |
| Metrics | `prom-client` → Prometheus → Grafana | Industry standard |
| Tracing | OpenTelemetry SDK + OTLP → Tempo or Jaeger (local) / Grafana Cloud (hosted) | Vendor-neutral |
| Testing | Vitest + Fastify `inject()` + **Testcontainers** + fast-check + k6 + Toxiproxy (Jest was replaced because NestJS 12 is ESM-only: ADR-0002) | Real PostgreSQL/Redis in integration tests, because `SKIP LOCKED` semantics cannot be mocked faithfully |
| Monorepo | **pnpm workspaces + Turborepo** | Shared packages, cached builds, simple CI |
| Packaging | Docker multi-stage images; Docker Compose with profiles | Portable local and hosted runtime |
| CI/CD | GitHub Actions | Free for public repositories |

### 4.2 Why a modular monolith

All server logic lives in **one NestJS codebase and one Docker image**. The image starts in one or more **roles**:

```
OUTBOX_ROLES=api                 # HTTP API only
OUTBOX_ROLES=dispatcher          # outbox relay + scheduler + sweeper
OUTBOX_ROLES=worker              # delivery execution
OUTBOX_ROLES=api,dispatcher,worker   # all-in-one (free-tier hosting, local dev)
```

This gives independent scaling (run three `worker` containers and one `api`) without microservice overhead: no inter-service RPC, no distributed transactions, and no duplicated models. Module boundaries are enforced in code (no cross-module repository access; communication only through module services), so a module can be extracted later if it ever needs to be. That is unlikely at this scale.

### 4.3 Proposed repository layout (high level, not prescriptive)

```
apps/
  server/            NestJS: modules + role entrypoints (api | dispatcher | worker)
  dashboard/         Next.js operational dashboard
  chaos-receiver/    Fastify app that simulates misbehaving subscribers
packages/
  contracts/         Zod schemas, API types, error codes (shared by server + dashboard)
  db/                Prisma schema, migrations, hand-written SQL
  webhooks/          Standard-Webhooks signing/verification helpers (used by server, receiver, docs)
infra/               config files mounted by Compose services (Prometheus, Grafana, OTel collector)
compose.yaml         local stack + profiles; at the root so `docker compose up` works from a fresh clone
tsconfig.base.json, eslint.config.mjs   shared root configs (no separate config packages)
tests/
  load/              k6 scripts
  chaos/             failure-injection scenarios + invariant checker
docs/
  outbox_pipeline.md (this file), adr/ (architecture decision records)
```

NestJS modules inside `apps/server`: `auth`, `tenancy`, `api-keys`, `events` (ingestion), `endpoints`, `subscriptions`, `deliveries` (query + replay), `outbox` (relay/fan-out), `scheduler` (enqueuer), `delivery-engine` (worker: HTTP client, signer, SSRF guard), `retry-policy`, `circuit-breaker`, `maintenance` (sweeper, retention), `observability`, `health`.

---

## 5. High-Level Architecture and Component Responsibilities

```mermaid
flowchart LR
    subgraph Producers
        P[Producer app<br/>API key]
    end

    subgraph Outbox["Outbox (single image, role-based processes)"]
        API[API role<br/>auth · validation · ingestion<br/>management · dashboard API]
        subgraph DISP[Dispatcher role]
            REL[Outbox relay<br/>fan-out]
            SCH[Scheduler<br/>enqueue due deliveries]
            SWP[Sweeper<br/>lease recovery · retention<br/>Redis-loss detection]
        end
        WRK[Worker role<br/>claim · sign · HTTP · record]
    end

    PG[(PostgreSQL<br/>source of truth)]
    RD[(Redis / BullMQ<br/>job transport · rate limits<br/>heartbeats - disposable)]
    DASH[Next.js dashboard<br/>BFF route handlers]
    U[Operator browser]
    S1[Subscriber endpoint A]
    S2[Subscriber endpoint B]
    OBS[Prometheus · Grafana<br/>OTel collector]

    P -- "POST /v1/events" --> API
    API -- "tx: event + outbox row" --> PG
    REL -- "SKIP LOCKED batch → deliveries" --> PG
    SCH -- "due deliveries" --> PG
    SCH -- "add job (id only)" --> RD
    SWP <--> PG
    SWP -. "epoch check" .-> RD
    RD -- "job" --> WRK
    WRK -- "claim / finalize" --> PG
    WRK -- "signed POST" --> S1
    WRK -- "signed POST" --> S2
    U --> DASH -- "session-authenticated" --> API
    API & DISP & WRK -. metrics/traces .-> OBS
```

| Component | Responsibilities | Depends on | Must keep working when… |
|---|---|---|---|
| **API** | API-key and session auth, validation, idempotent ingestion, CRUD for endpoints/subscriptions/keys, query APIs, replay commands, health | PostgreSQL (hard), Redis (soft: rate-limit counters only) | Redis is down: ingestion continues with a local in-memory rate-limit fallback |
| **Outbox relay** | Claims unprocessed outbox rows with `SKIP LOCKED` and creates delivery rows by matching subscriptions, in one transaction | PostgreSQL | Redis is down: fan-out continues, and deliveries wait in PG |
| **Scheduler** | Moves due deliveries (`pending`/`retry_scheduled`, due within a lookahead window) into BullMQ, applying a queue-depth high watermark (backpressure) | PostgreSQL, Redis | Redis is down: it pauses and retries; nothing is lost |
| **Sweeper** | Recovers expired leases, re-enqueues stale work, detects Redis data loss, applies retention, publishes gauge metrics. Singleton per cycle via a transaction-scoped advisory lock. | PostgreSQL, Redis | n/a |
| **Worker** | Atomically claims a delivery (lease + fencing token), enforces breaker/concurrency, signs, performs the HTTP request with SSRF guard and timeouts, records the attempt, schedules the next step | PostgreSQL, Redis, network | Postgres is briefly down: the job fails and BullMQ redelivers it; the DB claim guard prevents double recording |
| **Dashboard** | Operational UI. Reads only persisted state through the API. | API | n/a |
| **Chaos receiver** (dev/test only) | Deterministic misbehaving subscriber | n/a | n/a |

**Why the dispatcher is a separate role rather than living inside the API.** Its loops are long-running and singleton-ish (sweeper), and its load profile is unlike request/response traffic. Keeping it separate lets the API scale on HTTP load and workers scale on delivery load. In all-in-one mode it simply runs in the same process.

**Why not more processes.** Splitting relay, scheduler and sweeper into separate deployables would add operational surface without adding isolation: they all depend on the same database and share a failure domain. They stay as three loops in one role.

---

## 6. End-to-End Ingestion and Delivery Pipeline

### 6.1 Happy path

```mermaid
sequenceDiagram
    autonumber
    participant P as Producer
    participant A as API
    participant DB as PostgreSQL
    participant R as Relay (dispatcher)
    participant Q as BullMQ (Redis)
    participant W as Worker
    participant E as Endpoint

    P->>A: POST /v1/events (Bearer key, Idempotency-Key)
    A->>A: authenticate (hash lookup), validate (Zod), size check
    A->>DB: BEGIN
    A->>DB: INSERT events … ON CONFLICT (org, idem_key) DO NOTHING
    A->>DB: INSERT outbox_messages (event.created, event_id)
    A->>DB: COMMIT
    A-->>P: 202 {id: evt_…}
    Note over A,R: all-in-one mode: in-process "kick"<br/>split mode: relay polls (adaptive 100 ms–2 s)
    R->>DB: BEGIN; SELECT … FROM outbox_messages<br/>WHERE processed_at IS NULL FOR UPDATE SKIP LOCKED LIMIT 100
    R->>DB: INSERT deliveries SELECT … matching subscriptions<br/>(with publish lease set) ON CONFLICT (event_id, endpoint_id) DO NOTHING
    R->>DB: UPDATE outbox_messages SET processed_at; UPDATE events SET dispatched_at
    R->>DB: COMMIT (no locks held from here on)
    R->>Q: addBulk(jobId = d_<delivery>_a1) (fast path, no tx open)
    R->>DB: confirm: SET enqueued_at = now() WHERE publish_token = tok
    Q->>W: job {deliveryId, attempt: 1}
    W->>DB: claim tx: lock endpoint_health, check breaker + in-flight cap,<br/>UPDATE delivery → in_flight (lease token)
    W->>DB: load event payload + active signing secrets
    W->>E: POST (signed, timeout 15 s, SSRF-pinned IP)
    E-->>W: 200 OK
    W->>DB: finalize tx (fenced by lease token):<br/>INSERT attempt, delivery → succeeded, breaker reset
    W->>Q: ack job (removeOnComplete)
```

### 6.2 Stage-by-stage contract

| # | Stage | Durable effect | Atomicity boundary |
|---|---|---|---|
| 1 | Authenticate + validate | none | n/a |
| 2 | Idempotent ingest | `events` row + `outbox_messages` row | **One PG transaction** |
| 3 | Relay/fan-out | `deliveries` rows; outbox row marked processed | **One PG transaction** |
| 4 | Enqueue | BullMQ job; `deliveries.enqueued_at` | **Not atomic** (dual write). Uses the publication lease protocol (§10.2.1): claim in PG → commit → publish to Redis with no transaction open → confirm in PG. Made safe by deterministic job IDs, publish-lease expiry, the claim guard, and the publication reconciler. |
| 5 | Claim | delivery `in_flight` with lease token | One PG transaction (short) |
| 6 | HTTP attempt | external side effect | **No DB transaction is held during the HTTP call** |
| 7 | Finalize | immutable attempt row; new delivery state; breaker state | One PG transaction, fenced by lease token |
| 8 | Next step | retry job (if within lookahead) | Not atomic. Same publication protocol; the scheduler and reconciler backstop it. |

**Design rules.**
1. Every non-atomic step (4, 6, 8) is either *idempotent* or *re-derivable from PostgreSQL state*. That rule is the whole reliability argument, and §11.5 checks it against every crash point.
2. **No transaction or row lock is held across network I/O** (Redis calls or subscriber HTTP). Every step that touches the network is bracketed by short transactions that claim before it and confirm after it.

### 6.3 Why a two-stage outbox

The classic outbox pattern has one table that a relay publishes to a broker. Outbox uses two stages:

1. **`outbox_messages` → `deliveries`** (DB → DB, fully transactional). This keeps ingestion O(1) regardless of how many endpoints subscribe, and moves fan-out off the request path.
2. **`deliveries` → BullMQ** (DB → Redis, at-least-once). The `deliveries` table *is* the second outbox: a delivery that is due but not executing is, by definition, work that must be (re-)published.

This is why Redis loss is harmless: the authoritative "what must happen, and when" (`status`, `next_attempt_at`) always lives in PostgreSQL.

---

## 7. Database Model and Entity Relationships

### 7.1 Conventions

- **Primary keys:** UUIDv7 (time-ordered, so index locality is good and IDs reveal creation order). **The implementation targets PostgreSQL 17**, and all SQL calls a migration-defined `uuid_generate_v7()` function. On PG18 that function simply wraps the native `uuidv7()`; on PG17 it is a small SQL implementation. The application can also generate UUIDv7 itself where it inserts directly.
- **Public IDs:** [TypeID](https://github.com/jetify-com/typeid) encoding, `prefix_` + base32(UUIDv7), e.g. `evt_01jf8x5…`, `ep_…`, `dlv_…`, `key_…`. Storage stays `uuid`; the prefix is added and removed at the API boundary. Prefixes make IDs self-describing in logs and support tickets.
- **Tenant column:** every tenant-owned row carries `organization_id`. Child tables reference parents through **composite foreign keys** `(organization_id, parent_id)`, so the database itself refuses a delivery that points at another tenant's endpoint.
- **Timestamps:** `timestamptz`, UTC.
- **Enums:** PostgreSQL enums (via Prisma) for state columns.
- **Isolation level:** `READ COMMITTED` (default). Every invariant is enforced by a unique constraint, a conditional `UPDATE … WHERE state = …`, or an explicit row lock, never by "read, then decide in application code". `SERIALIZABLE` is unnecessary and would add retry overhead.

### 7.2 Entity–relationship diagram

```mermaid
erDiagram
    ORGANIZATION ||--o{ MEMBERSHIP : has
    USER ||--o{ MEMBERSHIP : has
    USER ||--o{ SESSION : has
    ORGANIZATION ||--o{ API_KEY : owns
    ORGANIZATION ||--o{ ENDPOINT : owns
    ENDPOINT ||--o{ ENDPOINT_SUBSCRIPTION : has
    ENDPOINT ||--o{ ENDPOINT_SECRET : has
    ENDPOINT ||--|| ENDPOINT_HEALTH : has
    ORGANIZATION ||--o{ EVENT : owns
    EVENT ||--|| OUTBOX_MESSAGE : "announced by"
    EVENT ||--o{ DELIVERY : "fans out to"
    ENDPOINT ||--o{ DELIVERY : receives
    DELIVERY ||--o{ DELIVERY_ATTEMPT : records
    ORGANIZATION ||--o{ AUDIT_LOG : records

    ORGANIZATION {
        uuid id PK
        text name
        text slug UK
        int retention_days
        timestamptz created_at
    }
    USER {
        uuid id PK
        citext email UK
        text password_hash
    }
    MEMBERSHIP {
        uuid organization_id PK
        uuid user_id PK
        enum role
    }
    SESSION {
        uuid id PK
        uuid user_id FK
        bytea token_hash UK
        timestamptz expires_at
    }
    API_KEY {
        uuid id PK
        uuid organization_id FK
        text lookup_prefix UK
        bytea key_hash
        text_array scopes
        timestamptz revoked_at
    }
    ENDPOINT {
        uuid id PK
        uuid organization_id FK
        text url
        enum status
        int max_attempts
        int timeout_ms
        int max_in_flight
    }
    ENDPOINT_SUBSCRIPTION {
        uuid id PK
        uuid endpoint_id FK
        text event_type_pattern
    }
    ENDPOINT_SECRET {
        uuid id PK
        uuid endpoint_id FK
        bytea ciphertext
        int key_version
        timestamptz expires_at
    }
    ENDPOINT_HEALTH {
        uuid endpoint_id PK
        enum circuit_state
        int consecutive_failures
        timestamptz next_probe_at
        timestamptz throttled_until
    }
    EVENT {
        uuid id PK
        uuid organization_id FK
        text event_type
        jsonb payload
        text idempotency_key
        bytea request_hash
        timestamptz dispatched_at
    }
    OUTBOX_MESSAGE {
        bigint id PK
        text kind
        uuid aggregate_id
        timestamptz processed_at
    }
    DELIVERY {
        uuid id PK
        uuid event_id FK
        uuid endpoint_id FK
        enum status
        int attempt_count
        int attempts_remaining
        timestamptz next_attempt_at
        uuid lease_token
        timestamptz lease_expires_at
    }
    DELIVERY_ATTEMPT {
        uuid id PK
        uuid delivery_id FK
        int attempt_number
        enum outcome
        int response_status
        int duration_ms
        text error_code
    }
    AUDIT_LOG {
        uuid id PK
        uuid organization_id FK
        text action
        jsonb metadata
    }
```

### 7.3 Entity specifications

#### Organization
- **Responsibility:** the tenant boundary. Everything except `users` and `sessions` belongs to exactly one organization.
- **Fields:** `id`, `name`, `slug` (unique), `retention_days` (default 30; 7 on the hosted demo), quota fields (`max_endpoints`, `max_events_per_minute`), `created_at`.
- **Deferred:** projects/environments (test vs live) within an org. The composite-FK design allows adding them later.

#### User, Membership, Session (dashboard identity, *added entities*)
- **Justification:** API keys authenticate *machines*. The dashboard needs *human* identity with roles. Mixing the two leads to keys with dashboard powers, which is a privilege-escalation risk.
- `users(email citext unique, password_hash argon2id)`.
- `memberships(organization_id, user_id, role ∈ {owner, admin, developer, viewer})`, PK `(organization_id, user_id)`.
- `sessions(token_hash bytea unique, user_id, expires_at, created_at, last_seen_at, ip, user_agent)`. The token is 256-bit random and only its SHA-256 is stored. Sessions slide on activity and expire absolutely after 7 days.

#### API Key
- **Format:** `obx_sk_<8-char lookup prefix>_<32-char base62 secret>`. The recognizable prefix enables secret-scanning rules (e.g., GitHub push protection custom patterns).
- **Storage:** `lookup_prefix` (unique, indexed) + `key_hash = HMAC-SHA256(server_pepper, full_key)`. Because keys carry 190+ bits of entropy, a slow hash (bcrypt/argon2) adds latency to every request without adding security. The pepper means a database dump alone cannot be used to verify guesses offline.
- **Fields:** `name`, `scopes text[]` (`events:write`, `events:read`, `endpoints:manage`, `deliveries:read`, `deliveries:replay`), `created_by_user_id`, `expires_at`, `revoked_at`, `last_used_at` (written at most once per minute per key, to avoid write amplification).
- **Indexes:** unique `(lookup_prefix)`; `(organization_id) WHERE revoked_at IS NULL`.

#### Endpoint
- **Responsibility:** a subscriber URL plus its delivery policy.
- **Fields:** `url` (normalized, validated: §12.5), `description`, `status ∈ {active, disabled}`, `disabled_reason ∈ {manual, auto_failing, gone_410}`, policy columns `max_attempts` (1–20, default 10), `backoff_base_ms` (default 10 000), `backoff_factor` (default 3), `backoff_max_ms` (default 6 h), `max_delivery_age_s` (default 72 h), `timeout_ms` (1 000–30 000, default 15 000), `max_in_flight` (1–50, default 5), `retry_client_errors bool` (default **false**: whether 3xx and non-429 4xx responses are retried, §11.1), `store_response_bodies bool` (default true: whether attempt rows keep a response body excerpt, §12.7), `created_at`, `updated_at`, `deleted_at` (soft delete preserves delivery history).
- **Constraints:** unique `(organization_id, id)` (target for composite FKs); `CHECK` ranges on policy columns.
- **Indexes:** `(organization_id, created_at DESC) WHERE deleted_at IS NULL`.

#### Endpoint Subscription
- **Fields:** `endpoint_id`, `organization_id`, `event_type_pattern` (`order.created` | `order.*` | `*`).
- **Constraints:** unique `(endpoint_id, event_type_pattern)`; `CHECK` pattern validity.
- **Indexes:** `(organization_id, event_type_pattern)` for fan-out matching.
- **Alternative considered:** `text[]` on `endpoints`. Rejected because a table is queryable from both directions ("who subscribes to `order.created`?") and gives clean auditability.

#### Endpoint Secret (*added entity*)
- **Justification:** rotation requires **multiple simultaneously valid secrets** per endpoint.
- **Fields:** `endpoint_id`, `ciphertext bytea`, `nonce bytea`, `key_version int` (which master key encrypted it), `created_at`, `expires_at` (NULL = current; set to `now() + grace` when rotated out), `revoked_at`.
- **Invariant:** at most one secret with `expires_at IS NULL` per endpoint (partial unique index).
- Active secrets are those where `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`. Every active secret produces a signature (§12.3).

#### Endpoint Health (*added entity*)
- **Justification:** circuit-breaker and throttle state is **hot, frequently updated runtime state**. Keeping it off `endpoints` separates configuration from runtime state, keeps `endpoints` rows stable (fewer dead tuples, simpler caching), and gives the claim transaction a dedicated row to lock as the per-endpoint serialization point.
- **Fields:** `endpoint_id` PK, `circuit_state ∈ {closed, open, half_open}`, `circuit_generation int` (incremented every time the circuit opens; see §11.4 for why), `consecutive_failures`, `opened_at`, `next_probe_at`, `cooldown_ms`, `probe_token uuid` (lease token of the single half-open probe), `probe_lease_expires_at`, `throttled_until` (from 429/Retry-After), `failing_since`, `last_success_at`, `last_failure_at`.

#### Event
- **Responsibility:** the immutable fact submitted by the producer.
- **Fields:** `id`, `organization_id`, `event_type` (regex `^[a-z0-9_]+(\.[a-z0-9_]+){0,4}$`), `payload jsonb` (the `data` object), `payload_bytes int`, `idempotency_key text NULL`, `request_hash bytea` (SHA-256 of canonical request, for idempotency mismatch detection), `api_key_id`, `occurred_at` (producer-supplied, optional), `created_at`, `dispatched_at` and `fanout_count` (both set once by the relay: when, and to how many endpoints, the event was dispatched).
- **Constraints:** `UNIQUE (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (the ingestion idempotency guarantee); `CHECK (payload_bytes <= 262144)`.
- **Indexes:** `(organization_id, created_at DESC, id DESC)` for listing/keyset pagination; `(organization_id, event_type, created_at DESC)` for filtering.
- **Immutability:** only `dispatched_at` and `fanout_count` are ever written after insert, each exactly once.

#### Outbox Message
- **Responsibility:** a durable "something needs to happen asynchronously" record, written in the same transaction as the state change that requires it.
- **Fields:** `id bigint GENERATED ALWAYS AS IDENTITY`, `kind` (`event.created`; later `replay.bulk`), `organization_id`, `aggregate_id uuid`, `traceparent text` (W3C trace context captured at ingestion), `created_at`, `available_at` (supports delayed processing/backoff on relay errors), `processed_at`, `relay_attempts int`, `last_error text`.
- **Indexes:** partial `(id) WHERE processed_at IS NULL`. This index stays tiny because processed rows drop out of it.
- **Why a bigint identity:** cheap and roughly insertion-ordered. Identity values are allocated *before* commit, so they are **not** strictly commit-ordered; the relay never assumes they are (it scans all unprocessed rows, not "rows after the last ID").
- **Why separate from `events`:** a narrow, hot, aggressively pruned table (processed rows are deleted after 24 h) is cheaper to scan with `SKIP LOCKED` than the large `events` table. It also generalizes to other asynchronous commands (bulk replay).

#### Delivery
- **Responsibility:** the state machine for one (event, endpoint) pair.
- **Fields:** `id`, `organization_id`, `event_id`, `endpoint_id`, `matched_pattern` (dispatch-time snapshot: which subscription pattern caused this delivery), `status` (§8.2), `attempt_count` (monotonic, numbers attempts), `attempts_remaining` (retry budget, reset by replay), `cycle_started_at` (start of current retry cycle, used for max-age), `next_attempt_at`, publication state `publish_token uuid` / `publish_lease_expires_at` / `enqueued_at` (§10.2.1), execution lease `lease_token uuid` / `lease_expires_at`, `last_attempt_at`, `last_response_status`, `last_error_code`, `succeeded_at`, `dead_at`, `dead_reason`, `replay_count`, `created_at`, `updated_at`.
- **Constraints:** `UNIQUE (event_id, endpoint_id)` (fan-out idempotency); composite FKs `(organization_id, event_id)` and `(organization_id, endpoint_id)`; `CHECK (status <> 'in_flight' OR lease_token IS NOT NULL)`.
- **Indexes:**
  - `(next_attempt_at) WHERE status IN ('pending','retry_scheduled')` for the scheduler scan and the publication reconciler
  - `(lease_expires_at) WHERE status = 'in_flight'` for the sweeper scan
  - `(endpoint_id) WHERE status = 'in_flight'` for the in-flight cap count
  - `(organization_id, created_at DESC, id DESC)` for listing
  - `(organization_id, status, created_at DESC)` for the dead-letter view
  - `(event_id)` for event detail

#### Delivery Attempt
- **Responsibility:** **immutable** record of one HTTP attempt (or one lost attempt).
- **Fields:** `id`, `organization_id`, `delivery_id`, `attempt_number`, `trigger ∈ {initial, retry, manual_replay, test}`, `started_at`, `finished_at`, `duration_ms`, `request_url`, `request_headers jsonb` (signature values redacted to their first 8 chars), `resolved_ip inet`, `response_status`, `response_headers jsonb` (allow-list only: `content-type`, `content-length`, `retry-after`, `location`, `date`, `x-request-id`; never `set-cookie` or auth headers), `response_body_excerpt text` (≤ 4 KiB, UTF-8 with replacement; NULL when the endpoint disables body storage, §12.7), `response_body_truncated bool`, `outcome ∈ {success, retryable_failure, permanent_failure, unknown, not_sent}`, `error_code` (§11.1), `error_message`, `circuit_generation` (breaker generation at claim time, §11.4), `is_probe bool`, `worker_id`, `trace_id`.
- **`unknown`** = the worker lost its lease, so the result was never recorded (the request may or may not have been sent). **`not_sent`** = the worker abandoned the attempt before sending (pre-send lease check), and the attempt budget is refunded.
- **Constraints:** `UNIQUE (delivery_id, attempt_number)` (delivery-processing idempotency).
- **Immutability enforcement:** `BEFORE UPDATE` trigger raises an exception. `DELETE` is allowed only through retention jobs.
- **Indexes:** `(delivery_id, attempt_number)` (the unique index); `(organization_id, started_at DESC)`.

#### Audit Log (*added entity*)
- **Justification:** security-relevant actions (key creation/revocation, secret rotation/reveal, replays, endpoint disable, member changes) must be attributable.
- **Fields:** `organization_id`, `actor_type ∈ {user, api_key, system}`, `actor_id`, `action`, `target_type`, `target_id`, `metadata jsonb`, `ip`, `created_at`. Append-only.

### 7.4 Data retention

| Data | Default retention | Mechanism |
|---|---|---|
| `outbox_messages` (processed) | 24 h | Sweeper batch `DELETE … WHERE processed_at < now() - '24h' LIMIT 5000` |
| `events` + `deliveries` + `delivery_attempts` | `organization.retention_days` (30; demo 7) | Sweeper deletes events older than the cutoff **only if all their deliveries are terminal**, in batches; `ON DELETE CASCADE` removes children |
| `sessions` | expiry + 1 day | Sweeper |
| `audit_logs` | 90 days | Sweeper |
| BullMQ completed/failed jobs | none (removed immediately) | `removeOnComplete: true`, `removeOnFail: true`. Redis is never history, and a retained job would occupy its deterministic ID and block re-publication (§10.2.2). |

**Future (post-MVP):** monthly range partitioning of `events`, `deliveries` and `delivery_attempts` by `created_at`, so retention becomes `DROP PARTITION` instead of `DELETE` (no bloat, no vacuum pressure). Not justified until volumes are in the tens of millions of rows. It is noted here because partitioning changes primary keys, so the decision should be revisited before data exists.

**Storage budget (free tier).** Neon Free allows 1 GB per project. With ~2 KiB average payloads and ~1 KiB of attempt metadata per attempt, 7-day retention supports roughly 100–200k events in that budget. The hosted demo enforces per-org daily event quotas accordingly.

---

## 8. Event and Delivery State Machines

### 8.1 Event

Events are facts and have a deliberately minimal lifecycle. Aggregate delivery status ("3/4 delivered, 1 dead") is **derived** from deliveries at query time, never denormalized. Denormalized counters would be another thing that can drift.

```mermaid
stateDiagram-v2
    [*] --> accepted : ingestion tx commits
    accepted --> dispatched : relay creates deliveries<br/>(possibly zero: no subscribers)
    dispatched --> [*] : retention deletes (all deliveries terminal)
```

### 8.2 Delivery

```mermaid
stateDiagram-v2
    [*] --> pending : fan-out
    pending --> in_flight : claim (lease + attempt_count++)
    retry_scheduled --> in_flight : claim when due
    pending --> pending : deferred (circuit open, in-flight cap, throttled) - no attempt consumed
    retry_scheduled --> retry_scheduled : deferred
    in_flight --> succeeded : 2xx
    in_flight --> retry_scheduled : retryable failure, budget left, within max age
    in_flight --> retry_scheduled : lease expired (sweeper records outcome=unknown)
    in_flight --> dead : permanent failure, budget exhausted, or max age exceeded
    pending --> dead : max age exceeded while deferred
    retry_scheduled --> dead : max age exceeded while deferred
    pending --> cancelled : endpoint disabled or deleted
    retry_scheduled --> cancelled : endpoint disabled or deleted
    dead --> pending : manual replay (budget reset)
    cancelled --> pending : manual replay (endpoint active again)
    succeeded --> pending : manual resend
    succeeded --> [*]
    dead --> [*]
    cancelled --> [*]
```

**Transition rules (all enforced by conditional SQL):**

| From | To | Guard (SQL `WHERE`) | Actor |
|---|---|---|---|
| pending / retry_scheduled | in_flight | `status IN (…) AND attempt_count = :expected AND next_attempt_at <= now() + 1s` + breaker/cap checks under endpoint row lock | Worker |
| in_flight | succeeded / retry_scheduled / dead | `lease_token = :token` (fencing) | Worker |
| in_flight | retry_scheduled / dead | `status = 'in_flight' AND lease_expires_at < now() - 5s` | Sweeper |
| dead / cancelled / succeeded | pending | `status IN ('dead','cancelled','succeeded')` (exactly one concurrent replay wins) | API |
| pending / retry_scheduled | cancelled | endpoint disabled/deleted, checked at claim time | Worker / API |

Terminal states are `succeeded`, `dead` and `cancelled`, and only manual replay leaves them.

---

## 9. Transactional Outbox Implementation Strategy

### 9.1 Ingestion transaction

```sql
BEGIN;  -- READ COMMITTED

INSERT INTO events (id, organization_id, event_type, payload, payload_bytes,
                    idempotency_key, request_hash, api_key_id, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
ON CONFLICT (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING id;

-- only if a row was returned:
INSERT INTO outbox_messages (kind, organization_id, aggregate_id, traceparent)
VALUES ('event.created', $2, $1, $9);

COMMIT;
```

- If the event insert returns no row, the key already exists. Load the existing event: if `request_hash` matches, return the original response with `Idempotent-Replayed: true`; otherwise return `422 idempotency_key_reused`.
- **Concurrency:** two simultaneous requests with the same key both attempt the insert. The unique index makes the second one *wait* for the first transaction to finish, after which it sees the conflict. No application-level locking and no "in-progress" state are needed, because the whole operation is a single short transaction.
- The event and its outbox message commit together or not at all, so no event can exist without being announced. This eliminates the dual-write problem at the ingestion boundary.

### 9.2 Relay (fan-out) transaction

```sql
BEGIN;

-- 1. Claim a batch; concurrent relays skip locked rows instead of blocking.
SELECT id, aggregate_id
FROM outbox_messages
WHERE processed_at IS NULL AND available_at <= now()
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;

-- 2. Fan out in one set-based statement. Each delivery records WHICH pattern matched
--    (a dispatch-time snapshot), and is born with a publish lease for the fast path (§10.2.1).
INSERT INTO deliveries (id, organization_id, event_id, endpoint_id, matched_pattern, status,
                        attempts_remaining, cycle_started_at, next_attempt_at,
                        publish_token, publish_lease_expires_at)
SELECT uuid_generate_v7(), ev.organization_id, ev.id, ep.id, m.pattern, 'pending',
       ep.max_attempts, now(), now(),
       $publish_tok, now() + interval '30 seconds'
FROM events ev
JOIN endpoints ep
  ON ep.organization_id = ev.organization_id
 AND ep.status = 'active' AND ep.deleted_at IS NULL
CROSS JOIN LATERAL (
    SELECT s.event_type_pattern AS pattern
    FROM endpoint_subscriptions s
    WHERE s.endpoint_id = ep.id
      AND ( s.event_type_pattern = ev.event_type
         OR s.event_type_pattern = '*'
         OR ( right(s.event_type_pattern, 2) = '.*'
              AND starts_with(ev.event_type, left(s.event_type_pattern, -1)) ) )
    ORDER BY (s.event_type_pattern = ev.event_type) DESC,      -- most specific match wins
             length(s.event_type_pattern) DESC
    LIMIT 1
) m
WHERE ev.id = ANY($claimed_event_ids)
ON CONFLICT (event_id, endpoint_id) DO NOTHING
RETURNING id, attempt_count, next_attempt_at;

-- 3. Mark processed; record fan-out size as a dispatch-time fact.
UPDATE outbox_messages SET processed_at = now() WHERE id = ANY($claimed_ids);
UPDATE events e SET dispatched_at = now(),
       fanout_count = (SELECT count(*) FROM deliveries d WHERE d.event_id = e.id)
WHERE e.id = ANY($claimed_event_ids);

COMMIT;
-- 4. After commit, with no transaction open: publish + confirm returned deliveries (§10.2.1).
```

> **Why `starts_with` and not `LIKE`.** v0.1 used `ev.event_type LIKE 'prefix' || '%'`. In `LIKE`, `_` is a single-character wildcard, and event types may contain underscores, so the pattern `user_profile.*` would also have matched `userXprofile.updated`. `starts_with()` (PostgreSQL 11+) is an exact prefix test with no wildcard escaping to get wrong. A unit test pins this down (§15.2).

**Correctness properties:**

| Concern | Resolution |
|---|---|
| Concurrent relays | `FOR UPDATE SKIP LOCKED` hands each relay a disjoint batch with no blocking. Any number of dispatcher replicas is safe. |
| Relay crashes mid-transaction | The transaction rolls back and the row locks are released. The rows remain unprocessed, and the next poll picks them up. |
| Relay processes the same message twice (e.g., commit acknowledged but connection dropped) | `ON CONFLICT (event_id, endpoint_id) DO NOTHING` makes fan-out idempotent |
| Poison message (fan-out SQL error for one event) | Catch per batch, retry rows individually; failing row gets `relay_attempts++`, `available_at = now() + backoff`, `last_error`; after 10 attempts it raises an alert metric (no silent drop) |
| Subscription semantics | Subscriptions are evaluated **at dispatch time** (typically < 1 s after ingestion). This is documented: an endpoint created 1 s after an event may or may not receive it. Because subscriptions can change later, the dispatch-time decision is **recorded**: `deliveries.matched_pattern` says why each endpoint received the event, and `events.fanout_count` says how many endpoints it went to. Nothing downstream (dashboard, tests) re-derives historical fan-out from today's subscription table. |
| Fan-out on large orgs | Endpoints per org are bounded by quota (default 20), so the set-based insert is cheap |

### 9.3 Waking the relay: polling vs LISTEN/NOTIFY

| Option | Pros | Cons | Decision |
|---|---|---|---|
| Fixed-interval polling | Simple, robust, works through any pooler | Latency vs. load trade-off | ✅ base mechanism |
| **Adaptive polling** | Tight loop while batches are full (immediately re-poll), back off to 2 s when empty | Slightly more logic | ✅ **MVP** |
| In-process kick | Zero-latency in all-in-one mode (API calls `relay.kick()` after commit) | Only works in one process | ✅ MVP, in addition |
| `LISTEN/NOTIFY` | Low latency across processes | Needs a dedicated **non-pooled** session connection (does not work through PgBouncer transaction pooling, e.g., Neon's pooled endpoint); notifications are lost while disconnected, so polling is still required | Deferred: optional optimization |

Polling stays the correctness mechanism; every wake-up signal is only a latency hint.

### 9.4 PgBouncer / pooled connection compatibility

- Use **transaction-scoped** advisory locks (`pg_try_advisory_xact_lock`) for sweeper singletons. Session-scoped advisory locks are unsafe behind transaction pooling.
- Run migrations over the **direct** (unpooled) connection string.
- Keep connection pools small per process (e.g., 5 API, 3 dispatcher, 5 worker) to fit free-tier connection limits. No transaction is ever held across network I/O.

---

## 10. Queue and Worker Processing Strategy

### 10.1 What Redis holds, and what it doesn't

| Lives in Redis | Lives in PostgreSQL |
|---|---|
| BullMQ jobs `{deliveryId, attemptNumber, traceparent}`: **IDs only, never payloads** | Events, payloads, deliveries, attempts, schedules, breaker state |
| Rate-limiter counters | Retry policy and `next_attempt_at` |
| Worker heartbeats (TTL keys) | Everything shown in the dashboard |
| `outbox:epoch` marker (Redis-loss detection) | |

Keeping payloads out of Redis keeps memory bounded (important for 25–256 MB free-tier Redis), means Redis holds no tenant data, and makes jobs trivially reconstructable.

**Redis configuration:** `maxmemory-policy noeviction` (BullMQ requires it, since eviction silently drops jobs). AOF `appendfsync everysec` where self-hosted, to reduce recovery work; correctness does not depend on it.

### 10.2 Scheduler (enqueuer)

Postgres decides **what** and **when**. BullMQ decides **who** (which worker) and handles **short delays**.

#### 10.2.1 Publication lease protocol

**Rule: no PostgreSQL row lock or open transaction is ever held across a Redis call.** (v0.1 held `FOR UPDATE` locks while calling BullMQ. If Redis stalled, that pinned row locks and a pooled connection, and blocked workers and replays touching those rows. Fixed in v0.2.)

Publishing a delivery to the queue is a three-step protocol over two delivery columns:

| Column | Meaning |
|---|---|
| `publish_token uuid`, `publish_lease_expires_at timestamptz` | "A publisher has claimed this delivery's current attempt for publication, but hasn't confirmed it yet." The lease is 30 s. |
| `enqueued_at timestamptz` | "A job for the **current** attempt was confirmed added to BullMQ at this time." Reset to NULL whenever the attempt number changes (finalize, sweeper, replay). |

```sql
-- STEP 1: claim publication (single autocommitted statement; locks live only for this statement)
UPDATE deliveries d
SET publish_token = $tok,
    publish_lease_expires_at = now() + interval '30 seconds'
WHERE d.id IN (
    SELECT id FROM deliveries
    WHERE status IN ('pending', 'retry_scheduled')
      AND next_attempt_at <= now() + interval '60 seconds'          -- lookahead
      AND enqueued_at IS NULL
      AND (publish_lease_expires_at IS NULL OR publish_lease_expires_at < now())
    ORDER BY next_attempt_at
    LIMIT 500
    FOR UPDATE SKIP LOCKED)
RETURNING d.id, d.attempt_count, d.next_attempt_at, now() AS db_now;
```

```text
-- STEP 2: publish (no transaction open). Redis client: enableOfflineQueue=false, commandTimeout ≈ 2 s,
--         so a dead Redis fails fast instead of buffering commands indefinitely.
queue.addBulk(rows.map(r => ({ jobId: d_<id>_a<attempt_count+1>, delay: max(0, next_attempt_at - db_now) })))

-- STEP 3a: confirm (fenced by token, so a slow publisher can't confirm work it no longer owns)
UPDATE deliveries SET enqueued_at = now(), publish_token = NULL, publish_lease_expires_at = NULL
WHERE id = ANY($ids) AND publish_token = $tok;

-- STEP 3b: on publish failure, release early so the next cycle retries without waiting for expiry
UPDATE deliveries SET publish_token = NULL, publish_lease_expires_at = NULL
WHERE id = ANY($ids) AND publish_token = $tok;
```

The same protocol is used by **every** publisher: the scheduler loop, the relay's fast path (the fan-out transaction inserts deliveries with the publish lease already set, then publishes after commit), and the worker's retry fast path (the finalize transaction sets the lease when the next attempt falls inside the lookahead).

**Crash analysis of the protocol:**

| Crash / failure point | State left behind | Recovery | Outcome |
|---|---|---|---|
| After step 1, before step 2 | Lease held, no job | Lease expires after 30 s; next cycle reclaims and publishes | Delay ≤ 30 s |
| During step 2 (partial `addBulk`) | Some jobs exist, lease held | Lease expires; re-publish uses the same deterministic job IDs, so existing jobs are no-ops | No duplicate jobs |
| After step 2, before step 3a | Jobs exist, lease held, `enqueued_at` NULL | Lease expires; re-add is a no-op while the job exists. If the job already ran, the delivery's attempt number or status has changed, so the row is no longer selected for that job ID. | No duplicate attempt |
| Slow publisher confirms after its lease was taken over | n/a | Token mismatch, so step 3a updates 0 rows | No incorrect confirmation |
| Redis down | Step 2 fails fast | Step 3b releases; loop backs off | No loss, delayed |
| Job confirmed, then lost inside Redis | `enqueued_at` set, job missing | **Publication reconciler** (§10.4, step 3) | Recovered ≤ grace + one sweeper cycle |

#### 10.2.2 Scheduler loop

```text
loop (adaptive; sleeps until min(next due, 5 s)):
  if queue.waiting + queue.delayed > HIGH_WATERMARK (e.g. 5 000): sleep; continue   # backpressure
  rows = STEP 1 (claim up to 500)
  if rows empty: sleep; continue
  try   { STEP 2; STEP 3a }
  catch { STEP 3b; back off }
```

- **Job ID:** `d_<deliveryUuid>_a<attemptNumber>`. Deterministic, so re-adding a job that still exists in Redis is a no-op in BullMQ. (BullMQ rejects `:` in custom IDs, hence underscores.)
- **Delay:** `max(0, next_attempt_at - db_now)`, computed from the **database clock** returned by step 1, never the publisher's local clock. Long backoffs (e.g., 6 h) stay in PostgreSQL until they enter the 60 s lookahead, so Redis never holds long-lived delayed jobs that it might lose.
- **Backpressure:** when the queue is deep, deliveries stay `pending` in PostgreSQL, which is the overflow buffer, rather than inflating Redis memory.
- **Job retention must not block re-publication.** A job ID that is still occupied in Redis turns re-adds into no-ops, so jobs are removed as soon as they finish: `removeOnComplete: true` **and** `removeOnFail: true`. (v0.1 kept failed jobs for 1 h. A job that failed before claiming, e.g. because PostgreSQL was briefly unreachable, would then block its own re-publication for an hour. Fixed in v0.2.) Failure history lives in PostgreSQL, not BullMQ.

### 10.3 Worker: claim → execute → finalize

BullMQ settings: `concurrency: 50` per worker process (I/O-bound), `attempts: 1` (**retries are application-managed**, §11.1), `lockDuration: 60 000`, `removeOnComplete: true`, `removeOnFail: true`, `maxStalledCount: 1`.

```ts
interface DeliveryJobData {
  deliveryId: string;     // uuid
  attemptNumber: number;  // expected attempt_count after claim
  traceparent?: string;   // W3C trace context
}

async function processDeliveryJob(job: Job<DeliveryJobData>) {
  const claim = await claimDelivery(job.data);           // short PG tx
  switch (claim.kind) {
    case 'stale':     return;                            // duplicate/obsolete job: ack & drop
    case 'cancelled': return;                            // endpoint disabled/deleted
    case 'deferred':                                     // breaker open / cap reached / throttled
      // the claim tx already wrote next_attempt_at = claim.until, so DB and dashboard agree
      await job.moveToDelayed(claim.until.getTime(), job.token);
      throw new DelayedError();                          // BullMQ idiom; no attempt consumed
    case 'claimed': break;
  }

  const req = await buildSignedRequest(claim);           // payload + active secrets (decrypted in memory)

  // Pre-send lease check: never START a request that could outlive our lease.
  // Remaining lease = (lease_expires_at - db_now at claim) - monotonic time elapsed since claim.
  if (claim.leaseRemainingMs() < claim.endpoint.timeoutMs + 5_000) {
    return finalizeNotSent(claim, 'lease_expiring');     // outcome not_sent; attempt budget refunded
  }

  const result = await httpDeliver(req, claim.endpoint); // SSRF-safe, AbortSignal timeout, size caps; never throws
  const next = decideNext(result, claim);                // classification + backoff (§11.1)

  const pub = await finalizeAttempt(claim, result, next); // PG tx fenced by lease_token; sets publish lease
  if (!pub) return;                                       // lease lost: sweeper already handled it
  if (pub.shouldPublish) await publishFastPath(pub);      // §10.2.1 steps 2–3; failures left to the scheduler
}
```

**Claim transaction** (the heart of concurrency control):

```sql
BEGIN;

-- Per-endpoint serialization point: claims for the same endpoint queue up briefly;
-- claims for different endpoints never contend.
SELECT * FROM endpoint_health WHERE endpoint_id = $endpoint FOR UPDATE;

-- In application code, under that lock:
--   • endpoint disabled/deleted          → mark delivery cancelled, return 'cancelled'
--   • throttled_until > now()            → defer until throttled_until
--   • circuit open & now < next_probe_at → defer until next_probe_at
--   • circuit open & now >= next_probe_at→ set half_open, probe_token = new lease token; this claim is the probe
--   • circuit half_open & probe active   → defer (short)
--   • in-flight count >= max_in_flight   → defer 1–3 s (jittered)
--   • cycle age > max_delivery_age       → mark dead('max_age_exceeded')
-- Every deferral runs: UPDATE deliveries SET next_attempt_at = $until WHERE id = $delivery
--   (keeps PG authoritative, and stops the publication reconciler from treating it as overdue).
-- The claim also captures endpoint_health.circuit_generation for breaker bookkeeping (§11.4).
SELECT count(*) FROM deliveries
WHERE endpoint_id = $endpoint AND status = 'in_flight' AND lease_expires_at > now();

UPDATE deliveries
SET status = 'in_flight',
    attempt_count = attempt_count + 1,
    attempts_remaining = attempts_remaining - 1,
    lease_token = gen_random_uuid(),
    lease_expires_at = now() + make_interval(secs => $timeout_s + 30),
    last_attempt_at = now()
WHERE id = $delivery
  AND status IN ('pending', 'retry_scheduled')
  AND attempt_count = $expected_attempt - 1      -- rejects stale/duplicate jobs
  AND next_attempt_at <= now() + interval '1 second'
RETURNING *, now() AS db_now;                    -- 0 rows ⇒ 'stale'

COMMIT;
```

The in-flight count is derived from **unexpired leases** rather than a counter, so a crashed worker can never leak a concurrency slot. Its lease simply expires.

**What the cap actually bounds.** `max_in_flight` bounds *active database claims*, not *HTTP requests physically open against the subscriber*. Normally the two are the same: each request has an `AbortSignal` timeout shorter than its lease, and the pre-send check stops a request from starting near lease expiry. The exception is a worker process that is **frozen** (stop-the-world GC, a container `SIGSTOP`, a VM pause) for longer than the 30 s lease margin. Its lease expires, the sweeper reschedules the delivery, and another worker may start a new attempt while the frozen worker's request is still open on the subscriber's side. Fencing stops the stale worker from *corrupting state*, but nothing can recall a request the subscriber already received. So the cap is a **soft bound**: it can be exceeded only by the number of workers frozen past their lease, and only temporarily. This is tested (§15.2, "stale worker") and listed in §19.4.

**Finalize transaction:**

```sql
BEGIN;
UPDATE deliveries
SET status = $next_status, next_attempt_at = $next_at, lease_token = NULL, lease_expires_at = NULL,
    last_response_status = $status, last_error_code = $err, succeeded_at = …, dead_at = …, dead_reason = …,
    enqueued_at = NULL,                                -- attempt number changed: previous publication is void
    publish_token            = CASE WHEN $publish_now THEN $pub_tok ELSE NULL END,
    publish_lease_expires_at = CASE WHEN $publish_now THEN now() + interval '30 seconds' ELSE NULL END
WHERE id = $delivery AND lease_token = $token          -- FENCING: stale worker cannot overwrite
RETURNING id;                                          -- 0 rows ⇒ ROLLBACK, return false
-- $publish_now = next state is retry_scheduled AND next_at <= now() + lookahead

INSERT INTO delivery_attempts (...) VALUES (...)
ON CONFLICT (delivery_id, attempt_number) DO NOTHING;

UPDATE endpoint_health SET ... ;                      -- breaker bookkeeping, generation-aware (§11.4)
COMMIT;
```

**Clock discipline.** Every lease, schedule and expiry timestamp is computed with PostgreSQL's `now()`, never with a worker's wall clock, so clock skew between containers cannot break lease logic. Workers convert to local durations using the `db_now` returned by the claim plus a monotonic timer.

**Lease and fencing.** The lease (timeout + 30 s) is longer than any legitimate attempt. If a worker stalls past its lease (a GC pause, a frozen container), the sweeper reclaims the delivery and records `outcome = unknown, error_code = lease_expired`. When the stalled worker eventually tries to finalize, its `lease_token` no longer matches, so its write is rejected. The HTTP request may have reached the subscriber, and that is the at-least-once trade-off made explicit.

### 10.4 Sweeper (maintenance loop, every 15–30 s, singleton via `pg_try_advisory_xact_lock`)

1. **Lease recovery:** `in_flight` with `lease_expires_at < now() - 5s` → insert attempt `{outcome: unknown, error_code: lease_expired}` (ON CONFLICT DO NOTHING) → `retry_scheduled` with backoff, or `dead` if the budget is exhausted.
2. **Total Redis loss, fast path (epoch marker):** read `outbox:epoch`. If it is missing (Redis restarted without persistence, was flushed, or was replaced), write a new epoch and run `UPDATE deliveries SET enqueued_at = NULL, publish_token = NULL, publish_lease_expires_at = NULL WHERE status IN ('pending','retry_scheduled')`. The scheduler then republishes everything due on its next cycle, with no per-job checks.
   **Limitation:** the epoch marker detects only *whole-dataset* loss. It cannot detect **partial** loss, where the epoch key survives but individual jobs vanish (e.g., failover to a lagging replica, or an operator deleting keys). Step 3 covers that case.
3. **Publication reconciler (partial loss and stuck jobs):** the authoritative check that every confirmed publication still has a live job.
   ```sql
   SELECT id, attempt_count, enqueued_at FROM deliveries
   WHERE status IN ('pending', 'retry_scheduled')
     AND enqueued_at IS NOT NULL
     AND next_attempt_at < now() - interval '30 seconds'   -- overdue beyond grace
   ORDER BY next_attempt_at
   LIMIT 500;
   ```
   For each row, look up the job's state in BullMQ (`getJobState(d_<id>_a<attempt_count+1>)`, pipelined):
   - `waiting` / `delayed` / `active`: the job is alive and the delivery is overdue only because of backlog. Nothing to do; counted in `outbox_queue_wait_seconds`.
   - `unknown` (missing) or `failed`: remove any failed job, then void the publication **conditionally**: `UPDATE deliveries SET enqueued_at = NULL WHERE id = $id AND attempt_count = $seen_attempt AND enqueued_at = $seen_enqueued_at AND status IN ('pending','retry_scheduled')`. If a worker advanced the delivery in the meantime (the job finished normally and was removed), the update matches 0 rows, so no false recovery happens. Otherwise the scheduler republishes it on its next cycle.

   In healthy operation, overdue rows exist only during backlog, so the reconciler does almost no Redis calls. **Recovery bound for partial loss:** due time + 30 s grace + ≤ 1 sweeper cycle (30 s) + ≤ 1 scheduler cycle (5 s), so about 65 s after the job was due.
4. **Stale outbox detection:** gauge for `oldest unprocessed outbox age`; alert if > 60 s.
5. **Auto-disable:** endpoints with `failing_since < now() - 5 days` → `disabled (auto_failing)`, audit log entry; their pending deliveries → `cancelled` at next claim.
6. **Retention** (§7.4), at most once per hour.
7. **Gauges:** backlog counts, queue depths, open circuits, reconciler recoveries.

### 10.5 Why application-managed retries instead of BullMQ `attempts/backoff`

| BullMQ built-in retries | Application-managed (chosen) |
|---|---|
| Retry state lives in Redis and is lost with Redis | Retry state (`next_attempt_at`, budget) lives in PostgreSQL |
| Fixed/exponential backoff per job; awkward to honour `Retry-After` | Arbitrary per-attempt delay: Retry-After, breaker cooldown, policy |
| Each retry is invisible to the DB until it runs | Each scheduled retry is visible in the dashboard with its due time |
| Cannot "defer without consuming an attempt" | Deferral (breaker/cap) is a first-class concept |

---

## 11. Retry, Idempotency, Failure Isolation, and Recovery

### 11.1 Retry policy

```ts
interface RetryPolicy {
  maxAttempts: number;        // default 10 (including first attempt)
  backoffBaseMs: number;      // default 10_000
  backoffFactor: number;      // default 3
  backoffMaxMs: number;       // default 6 h
  maxDeliveryAgeMs: number;   // default 72 h (also bounds deferral)
}

function computeBackoff(p: RetryPolicy, attemptNumber: number, retryAfterMs?: number): number {
  const nominal = Math.min(p.backoffMaxMs, p.backoffBaseMs * p.backoffFactor ** (attemptNumber - 1));
  const jittered = nominal / 2 + Math.random() * (nominal / 2);    // "equal jitter"
  return retryAfterMs !== undefined
    ? Math.min(p.backoffMaxMs, Math.max(jittered, retryAfterMs))   // never retry sooner than asked
    : jittered;
}
```

Nominal default schedule: 10 s, 30 s, 1.5 m, 4.5 m, 13.5 m, 40.5 m, 2 h, 6 h, 6 h. That is about 15 h nominal (≈ 8–15 h with jitter) across 10 attempts. **Equal jitter** (rather than full jitter) guarantees a minimum spacing between attempts while still de-synchronizing retry storms after an outage.

**Response classification:**

| Result | Outcome | Retry? | Breaker counts it? | Notes |
|---|---|---|---|---|
| 2xx | success | n/a | resets | Response body is not interpreted |
| 3xx | permanent_failure | **no** (default; `retry_client_errors` toggles) | no | Redirects are **never followed** (§12.5). `error_code=redirect_not_followed`; the `Location` header is stored, and the dashboard says "endpoint URL redirects to X; update the URL". A redirect almost always means the configured URL is wrong (http→https, trailing slash, moved host), and retrying the same URL can't fix that. |
| 408, 425 | retryable_failure | yes | yes | |
| 429 | retryable_failure | yes (honour `Retry-After`) | **no** | Sets `endpoint_health.throttled_until` so *all* deliveries to that endpoint pause, not just this one |
| 5xx | retryable_failure | yes | yes | 503 + `Retry-After` honoured |
| 410 Gone | permanent_failure | no | n/a | Delivery → dead; endpoint auto-disabled (`gone_410`) |
| Other 4xx | permanent_failure | **no** (default; `retry_client_errors` toggles) | no | Deterministic rejection; retrying is wasteful. Replay after fixing. An endpoint that legitimately returns 401/404 during its own deploys can turn on `retry_client_errors`. |
| Timeout (connect/headers/body) | retryable_failure | yes | yes | `error_code ∈ {connect_timeout, response_timeout}` |
| DNS failure, ECONNREFUSED, ECONNRESET, TLS error | retryable_failure | yes | yes | |
| SSRF block (resolved to forbidden IP) | permanent_failure | no | no | `error_code=destination_forbidden`; security metric incremented |
| Response > size cap | success/failure judged by status; body truncated | n/a | n/a | Socket destroyed after cap |

`Retry-After` parsing accepts delta-seconds or an HTTP-date. Values are clamped to `[1 s, backoffMaxMs]`, and invalid values are ignored.

When `retry_client_errors = true`, 3xx and non-429/non-410 4xx responses become `retryable_failure`, but they still **do not count toward the circuit breaker**: they show the endpoint is reachable and answering, just rejecting the request. 410 is always permanent.

### 11.2 Delivery guarantees: at-least-once, explicitly

Exactly-once delivery to an arbitrary HTTP endpoint is impossible: a request can be fully processed by the subscriber while its response is lost (timeout, connection reset, our crash). The sender cannot distinguish "not received" from "received, ack lost", so it must choose between possible loss (at-most-once) and possible duplication (at-least-once). Outbox chooses **at-least-once**, and gives subscribers what they need to achieve **effectively-once processing**:

| Identifier | Header | Stability | Purpose |
|---|---|---|---|
| Event ID | `webhook-id: evt_…` (Standard Webhooks) | Identical across **all retries and replays** of the event to a given endpoint | **Subscriber dedup key**: `INSERT INTO processed_webhooks(id) ON CONFLICT DO NOTHING` |
| Delivery ID | `outbox-delivery-id: dlv_…` | Stable per (event, endpoint) | Support/debugging correlation |
| Attempt number | `outbox-attempt: 3` | Changes per attempt | Diagnostics |
| Timestamp | `webhook-timestamp` | Per attempt (signed) | Replay-attack window |

The receiver documentation will include a short "how to deduplicate" guide and a verification snippet.

### 11.3 Idempotency: two distinct problems

| | Ingestion idempotency | Delivery-processing idempotency |
|---|---|---|
| **Threat** | Producer retries `POST /v1/events` after a timeout, creating duplicate events | Duplicate BullMQ jobs, stalled-job redelivery, concurrent relays/sweepers, double replay clicks |
| **Key** | Client-supplied `Idempotency-Key` header, scoped per organization | System-derived: `(event_id, endpoint_id)`, `(delivery_id, attempt_number)`, `jobId`, `lease_token` |
| **DB guarantee** | `UNIQUE (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL` + `request_hash` comparison | `UNIQUE (event_id, endpoint_id)` on deliveries; `UNIQUE (delivery_id, attempt_number)` on attempts; conditional claim `WHERE attempt_count = expected - 1`; fenced finalize `WHERE lease_token = …` |
| **Window** | Lifetime of the event (= retention). Simpler than a separate expiring key table and stricter. | Permanent |
| **Behaviour on duplicate** | Same body → original response replayed (`Idempotent-Replayed: true`); different body → `422` | Duplicate job is acked and dropped; duplicate attempt record ignored |
| **Without a key** | Each request creates a new event. The docs strongly recommend sending a key. | n/a |

Important nuance: delivery-processing idempotency prevents duplicate *state transitions*, not duplicate *HTTP requests*. A duplicate HTTP request is possible only in the lease-expiry window (§10.3), and subscriber-side dedup on `webhook-id` handles it.

### 11.4 Failure isolation

| Mechanism | What it isolates | Default |
|---|---|---|
| Short, bounded timeouts | A hung endpoint holds a worker slot for at most `timeout_ms` | 15 s (max 30 s) |
| High worker concurrency | Slots are cheap async I/O, not threads | 50 per worker process |
| **Per-endpoint in-flight cap** | A slow endpoint can occupy at most `max_in_flight` slots; excess jobs are **deferred** (moved to delayed), not blocking | 5 |
| **Circuit breaker** (per endpoint, shared via PG) | A dead endpoint stops consuming slots at all | open after 5 consecutive counted failures |
| 429 throttle state | A rate-limiting subscriber is paused as a whole | from `Retry-After` |
| Per-org ingestion rate limit + endpoint quota | One tenant's outbound concurrency ≤ `endpoints × max_in_flight` (implicitly bounded); one tenant's ingestion cannot flood the pipeline | 600 events/min, 20 endpoints (demo) |
| Queue high watermark | Redis memory bounded; PG absorbs backlog | 5 000 jobs |

**Circuit breaker:**

```mermaid
stateDiagram-v2
    [*] --> closed
    closed --> open : consecutive_failures >= 5
    open --> half_open : now >= next_probe_at (next claim becomes the single probe)
    half_open --> closed : probe succeeds (reset failures, cooldown = 30 s)
    half_open --> open : probe fails (cooldown x2, max 10 min)
    closed --> closed : success resets counter
```

- Breaker state lives in `endpoint_health` (PostgreSQL), so **all workers share one view**. An in-memory breaker per process would let N workers each send 5 failing requests.
- Exactly one probe: the claim transaction sets `half_open`, `probe_token` and `probe_lease_expires_at` under the row lock, and concurrent claims see the probe in progress and defer.
- Deferrals while open do **not** consume attempts, but `maxDeliveryAgeMs` still applies, so a permanently dead endpoint eventually dead-letters its deliveries instead of holding them forever.

**Concurrent and out-of-order completions.** With `max_in_flight > 1`, several attempts to one endpoint are open at once and can finish in any order. In particular, attempts that started *before* the circuit opened can finish *after* it opened. Without a rule, five of those late failures could re-open a circuit that had just moved to half-open, or a late success could close it while the probe is still running. The rules, all applied in the finalize transaction under the `endpoint_health` row lock:

1. **"Consecutive" means completion order**, i.e., the order in which finalize transactions acquire the row lock. Start order is irrelevant.
2. **Generations.** `circuit_generation` increments each time the circuit opens, and each claim records the generation it ran under. A completion from an **older generation** is recorded in `delivery_attempts` as normal but **does not touch breaker state**. It describes the endpoint's health before the breaker already reacted.
3. **Half-open is decided only by the probe.** While `half_open`, only the attempt whose lease token equals `probe_token` can move the circuit to `closed` or `open`. Other completions in the same generation are recorded but ignored by the breaker.
4. **Closed:** a counted success resets `consecutive_failures` to 0, a counted failure increments it, and reaching the threshold opens the circuit (generation + 1).

These rules make breaker transitions deterministic for any interleaving of completions, which is exactly what the out-of-order completion test checks (§15.2).

**Known limit (documented trade-off):** the `endpoint_health` row lock serializes claims *per endpoint*. That is deliberate and cheap at portfolio scale (hundreds of claims/s per endpoint), but a single extremely hot endpoint would bottleneck on it. The escape hatch is a Redis-based lease semaphore per endpoint, deferred.

**Fairness:** a single shared BullMQ queue is FIFO across tenants, so a burst from tenant A delays tenant B's *first attempts* by queue wait time, though not by A's endpoint slowness (that is bounded by caps and breakers). True weighted fair queuing needs per-tenant queues (BullMQ Pro "groups" or N queues). It is deferred; queue-wait time per tenant will be measured to decide whether it's needed.

### 11.5 Crash and failure recovery matrix

| # | Failure point | State after failure | Recovery | Result |
|---|---|---|---|---|
| 1 | API crashes before commit | Nothing persisted; client gets error/timeout | Client retries with same `Idempotency-Key` | No loss, no duplicate |
| 2 | API crashes after commit, before response | Event + outbox row persisted | Client retries → idempotent replay of original response | No duplicate |
| 3 | Relay crashes mid-transaction | Rolled back; outbox row unprocessed, locks released | Next relay poll | No loss |
| 4 | Relay commits, crashes before publishing | Deliveries `pending` with a publish lease, no job | Publish lease expires (30 s); scheduler reclaims and publishes | Delay ≤ 30 s, no loss |
| 5 | Publish succeeds, crash before confirm | Job in Redis; lease held; `enqueued_at` NULL | After lease expiry the scheduler re-adds the **same jobId**: a no-op while the job exists. If it already ran, the delivery's attempt/status changed, so it isn't reselected. | No duplicate attempt |
| 6 | Redis down | Publish fails fast (offline queue disabled); ingestion and fan-out continue; **no PG locks held** | Publisher releases its lease; scheduler backs off; on recovery, publishes backlog | Delayed, no loss |
| 7a | **Total** Redis data loss (restart without AOF, FLUSHALL, new instance) | All jobs gone, epoch key gone | Sweeper detects missing epoch → voids all publications → scheduler republishes from PG | Delayed ≤ 1 sweeper cycle + 1 scheduler cycle, no loss |
| 7b | **Partial** Redis data loss (epoch survives, e.g. failover to a lagging replica, or deleted keys) | Some confirmed jobs missing | Publication reconciler finds overdue deliveries whose job is `unknown`/`failed` → voids them conditionally → scheduler republishes | Delayed ≤ ~65 s after due time, no loss |
| 7c | Job failed in BullMQ before claiming (e.g., PG briefly unreachable) | Delivery still due; job removed (`removeOnFail: true`) | Reconciler treats it as missing → republish | Delayed, no loss |
| 8 | Worker crashes after claim, before HTTP | Delivery `in_flight`, lease running | Sweeper after lease expiry → attempt `unknown/lease_expired` → retry | Attempt consumed; no loss |
| 9 | Worker crashes after HTTP sent, before finalize | Subscriber may have processed it | Same as 8; retry sends again with same `webhook-id` | **Possible duplicate**, deduped by subscriber |
| 10 | Worker freezes past its lease, then resumes | Sweeper already rescheduled; another worker may be attempting | Stale worker's finalize is rejected by the fencing token. Its HTTP request may still be open, so the endpoint can briefly see more than `max_in_flight` requests (§10.3, soft bound) | State stays consistent; possible duplicate, deduped by subscriber |
| 10b | Long pause between claim and send | Lease nearly expired before the request starts | Pre-send lease check abandons the attempt (`not_sent`, budget refunded) | No request started on an expiring lease |
| 11 | Duplicate job delivered (BullMQ stalled-job redelivery or double add) | Two workers hold the same job | Claim `WHERE attempt_count = expected-1` lets one win; the other gets 0 rows → drop | Exactly one attempt recorded |
| 12 | Postgres unavailable during finalize | HTTP done, result unrecorded; lease running | Job errors; lease expires → treated as #9 | Possible duplicate, deduped by subscriber |
| 13 | Postgres down entirely | Ingestion returns 503; workers fail claims | Everything resumes from PG state after recovery | No acknowledged loss |
| 14 | Concurrent replay requests | n/a | Conditional `UPDATE … WHERE status IN ('dead','cancelled','succeeded')`: one wins (202), the rest get `409` | One replay |
| 15 | Whole host restarts (free-tier sleep/redeploy) | Mix of the above | All loops are restart-safe; sweeper + scheduler reconstruct | Delayed, no loss |

```mermaid
sequenceDiagram
    participant DB as PostgreSQL
    participant S as Sweeper
    participant Sch as Scheduler
    participant Q as Redis (BullMQ)
    participant W as Worker
    Note over Q: Redis restarts with empty dataset
    S->>Q: GET outbox:epoch
    Q-->>S: (nil)
    S->>Q: SET outbox:epoch <new uuid>
    S->>DB: UPDATE deliveries SET enqueued_at = NULL, publish lease = NULL<br/>WHERE status IN ('pending','retry_scheduled')
    Sch->>DB: claim publication (UPDATE … SKIP LOCKED, autocommit)
    Sch->>Q: addBulk(d_<id>_a<n>, delay) (no tx open)
    Sch->>DB: confirm: SET enqueued_at = now() WHERE publish_token = tok
    Q->>W: jobs resume
    Note over W,DB: claim guard rejects any job whose attempt already ran
    Note over S,Q: partial loss (epoch survives) is caught instead by the<br/>publication reconciler: overdue + job missing → republish
```

### 11.6 Ordering

**Decision: no ordering guarantee in v1, stated explicitly in the API docs.**

Why: any retry reorders events. If event 1 fails and event 2 succeeds, guaranteeing order requires **head-of-line blocking**, where event 2 waits for event 1, and one stuck event then stops the whole stream for that endpoint. Concurrent workers and per-endpoint caps above 1 also reorder deliveries naturally.

What we provide instead:
- `created_at` and time-ordered UUIDv7 event IDs, so subscribers can detect stale events.
- Guidance: treat webhooks as *notifications*, and either fetch the latest state from the producer or compare a version/`updated_at` field included in `data`.

**Future opt-in design (not MVP):** endpoint flag `ordered=true` plus an event `ordering_key`. Deliveries for the same (endpoint, ordering_key) are claimed only if no earlier delivery with that key is non-terminal (`max_in_flight` is effectively 1 per key). A dead delivery blocks the key until it is replayed or skipped, a behaviour that must be surfaced loudly in the dashboard.

### 11.7 Dead-letter handling and replay

- `dead` is a **state**, not a separate table. The DLQ view is `WHERE status='dead'` with the partial index, so there is no copy to drift and every record keeps its full attempt history.
- **Single replay:** `POST /v1/deliveries/{id}/replay` → conditional update to `pending`, `attempts_remaining = endpoint.max_attempts`, `cycle_started_at = now()`, `next_attempt_at = now()`, `enqueued_at = NULL`, `replay_count++`, audit-logged. Attempt numbering continues (attempt 11, 12…) so history stays contiguous, and the attempt row's `trigger = manual_replay`. Replay of a `succeeded` delivery ("resend") requires `?force=true`.
- **Replay preconditions:** the endpoint must be `active` (else `409 endpoint_disabled`); the event must still exist (retention).
- **Bulk replay (post-MVP):** `POST /v1/endpoints/{id}/replay {status:"dead", since}` writes an outbox message `replay.bulk`; the relay processes it in batches of 500 with the same conditional update, giving a durable, resumable, rate-limited bulk operation using the existing outbox machinery.

---

## 12. Security Architecture

### 12.1 Authentication and authorization

| Principal | Credential | Where validated | Can do |
|---|---|---|---|
| Producer/integration | API key (`Authorization: Bearer obx_sk_…`) | API guard: lookup by prefix → constant-time compare of HMAC hash → scope check | Scoped API operations; **never** manage keys or members |
| Human operator | Session cookie (dashboard BFF) → forwarded as session token | API guard: SHA-256 token lookup, expiry, membership role | Everything permitted by role |

Role matrix (dashboard): `viewer` read-only · `developer` + manage endpoints, replay · `admin` + API keys, secrets, members · `owner` + org deletion/ownership transfer.

### 12.2 Tenant isolation

Defense in depth, in order of strength:

1. **Request context:** the auth guard resolves `organizationId` from the credential. It is **never** taken from the URL or body.
2. **Scoped repositories:** every repository method requires `organizationId`, and queries always include `WHERE organization_id = $org`. A lint rule or code review checklist forbids raw tenant-table access outside repositories.
3. **Composite foreign keys** make cross-tenant references (a delivery to another org's endpoint) impossible at the database level.
4. **Not-found semantics:** cross-tenant ID access returns `404`, never `403`, so resource existence doesn't leak.
5. **Automated cross-tenant test matrix:** for every endpoint, org B's credential against org A's resource IDs must return 404 (§15).
6. **PostgreSQL Row-Level Security (stretch, after M7):** `SET LOCAL app.org_id` per transaction + RLS policies. Deferred because it complicates pooled connections and Prisma transactions; layers 1–5 are sufficient and testable for the MVP.

### 12.3 Webhook signing: Standard Webhooks

**Decision:** adopt the open [Standard Webhooks](https://www.standardwebhooks.com/) specification rather than inventing a scheme. Subscribers can verify using existing libraries in many languages, and the spec natively supports rotation (multiple signatures).

```
webhook-id: evt_01jf8x5q3m…
webhook-timestamp: 1765012345
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4= v1,Hn3B…(old secret, during rotation)
content-type: application/json
user-agent: Outbox-Webhooks/1.0 (+https://<docs-url>)
outbox-delivery-id: dlv_01jf8x…
outbox-attempt: 3
```

```ts
// signed content = "{webhook-id}.{webhook-timestamp}.{raw body}"
function sign(secret: Buffer, msgId: string, ts: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${msgId}.${ts}.${body}`).digest('base64');
  return `v1,${mac}`;
}

function verify(secrets: Buffer[], headers: Headers, body: string, toleranceS = 300): boolean {
  const ts = Number(headers.get('webhook-timestamp'));
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceS) return false; // replay window
  const expected = secrets.map(s => Buffer.from(sign(s, headers.get('webhook-id')!, ts, body).slice(3), 'base64'));
  return (headers.get('webhook-signature') ?? '').split(' ').some(part => {
    const [ver, sig] = part.split(',');
    if (ver !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return expected.some(e => e.length === got.length && timingSafeEqual(e, got));   // constant time
  });
}
```

- The body is serialized **once per attempt** from the stored payload, and the exact bytes sent are the bytes signed.
- **Replay protection:** the timestamp is signed and receivers reject anything outside ±5 min. The receiver dedups on `webhook-id` for replays inside the window.
- Secrets are formatted `whsec_<base64(32 random bytes)>`, matching the spec.
- The `packages/webhooks` verification helper is tested **against the official Standard Webhooks library** to prove interoperability.

### 12.4 Secret storage and rotation

| Secret | Storage | Rotation |
|---|---|---|
| API keys | HMAC-SHA256(pepper) hash only; plaintext shown **once** at creation | Create new key → deploy → revoke old (both valid meanwhile); optional `expires_at` |
| Endpoint signing secrets | **AES-256-GCM** encrypted (`ciphertext`, `nonce`, auth tag) with a master key from env `OUTBOX_ENCRYPTION_KEYS` (versioned map); `key_version` stored per row; AAD = `endpoint_id` (prevents ciphertext swapping between rows) | `POST …/secrets/rotate {grace_seconds: 86400}`: new secret becomes current; old gets `expires_at = now()+grace`; both sign during grace |
| Master encryption key | Environment/secret manager of host; never in DB or repo | Add new version → new writes use it → background re-encrypt job → retire old version |
| Session tokens | SHA-256 hash | Logout/expiry; "revoke all sessions" |
| API key pepper | Env | Rotation requires re-issuing keys (documented limitation) |

HMAC signing needs the plaintext secret, so endpoint secrets must be *encrypted*, not hashed. Secret reveal in the dashboard requires `admin` and is audit-logged. A KMS (envelope encryption) is the production upgrade path; env-based keys are an explicit portfolio-scale trade-off.

### 12.5 SSRF protection

Outbox makes HTTP requests to user-supplied URLs, which makes it an SSRF vector into the hosting network and cloud metadata services. Controls:

**At registration and on every attempt:**
1. Parse with the WHATWG `URL` parser (normalizes decimal/octal/hex IPv4 forms). Require `https:` in hosted mode (`http:` only when `OUTBOX_ALLOW_INSECURE_HTTP=true`, dev only). Reject userinfo (`user:pass@`), and reject hostnames `localhost`, `*.localhost`, `*.internal`, `*.local`.
2. **Resolve DNS ourselves** (all A/AAAA records). Reject if **any** resolved address is in a forbidden range, then **pin** the connection to a validated IP via a custom undici `connect`/`lookup`, keeping the original hostname for TLS SNI and certificate verification. This defeats **DNS rebinding** (the TOCTOU between "check" and "connect").

Forbidden ranges (via `ipaddr.js` range classification plus explicit lists):

| IPv4 | IPv6 |
|---|---|
| `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`, `169.254.0.0/16` (link-local, **cloud metadata** `169.254.169.254`), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255/32` | `::/128`, `::1/128`, `fc00::/7` (ULA), `fe80::/10` (link-local), `ff00::/8`, `2001:db8::/32`, `64:ff9b::/96` (NAT64, check embedded v4), `::ffff:0:0/96` (v4-mapped, check embedded v4), `fd00:ec2::254` (AWS IMDS v6) |

3. **Redirects are never followed** (`redirect: 'manual'`). A redirect target would bypass validation, and webhook semantics don't need redirects.
4. **Limits:** connect timeout 5 s, total timeout `timeout_ms`, response body read capped at 64 KiB then socket destroyed, request body capped at 256 KiB.
5. TLS certificate verification is always on; there is no per-endpoint "insecure" option.
6. **Dev-mode escape hatch** `OUTBOX_ALLOW_PRIVATE_TARGETS=true` (needed for the chaos receiver on the Compose network). Startup **refuses** to boot with it enabled when `NODE_ENV=production`, and a test asserts that.
7. **Defense in depth (deferred):** route egress through an SSRF-filtering forward proxy (e.g., Stripe's Smokescreen) or a dedicated network namespace with no route to internal services.

### 12.6 Rate limiting and abuse prevention

- **Ingestion:** token bucket per API key and per org (`rate-limiter-flexible` on Redis), returning `429` with `Retry-After` and `RateLimit-*` headers. **If Redis is unavailable, fall back to an in-memory per-instance limiter** (fail-open but bounded), because ingestion must not depend on Redis.
- **Auth endpoints:** login rate-limited per IP and per email; constant-time responses for unknown users.
- **Outbound abuse:** a public Outbox instance could be used to flood third-party URLs. This is mitigated by per-endpoint `max_in_flight`, per-org quotas, endpoint count limits, the "test event" being rate-limited, and **hosted-demo signup being invite-only or GitHub-OAuth-gated** (§19).
- **Payload limits:** 256 KiB event payload (enforced by Fastify `bodyLimit` *before* parsing), JSON depth limit, max 20 headers per endpoint (if custom headers are added later).

### 12.7 Safe logging and redaction

- pino `redact` paths: `req.headers.authorization`, `req.headers.cookie`, `*.secret`, `*.apiKey`, `*.password`, `webhook-signature`, and event `payload`/`data` (never logged at info level).
- Logs carry IDs, not content: `organization_id`, `event_id`, `delivery_id`, `endpoint_id`, `attempt`, `status`, `duration_ms`, `error_code`, `trace_id`.
- Request IDs are echoed in `x-request-id` and included in every error response.

**Stored subscriber responses are sensitive data.** A subscriber's error page or JSON response can contain stack traces, internal hostnames, personal data or tokens. Outbox stores these responses because they are the most useful debugging artifact a webhook platform has, so they are handled as tenant data:
- At most 4 KiB of body per attempt; the rest is discarded at read time and never buffered beyond the 64 KiB read cap.
- Response headers are stored from an **allow-list** only (§7.3); `set-cookie`, `authorization` and other credential-bearing headers are never stored.
- Per-endpoint `store_response_bodies = false` disables body storage entirely. Status, timing and allow-listed headers are still recorded.
- Visible only to the owning organization's members with role ≥ `developer`; never written to logs, metrics or traces.
- Deleted with the attempt by retention (§7.4).
- Subscriber-facing docs warn: "do not echo secrets or personal data in webhook responses; Outbox stores a truncated copy for debugging."

### 12.8 Other controls

- Dashboard: `HttpOnly; Secure; SameSite=Lax` cookies; CSRF protection on BFF mutation routes (double-submit token or Origin check); strict CSP; no secrets in client bundles.
- Dependency scanning (`pnpm audit`/Dependabot) and container image scanning (Trivy) in CI.
- Principle of least privilege for DB roles: `app` role cannot `UPDATE delivery_attempts` (trigger + grants); migrations run under a separate role.

---

## 13. REST API Contract Overview

### 13.1 Conventions

- Base path `/v1`. Breaking changes → `/v2`; additive changes are non-breaking (clients must ignore unknown fields).
- JSON, `snake_case` fields, ISO-8601 UTC timestamps, TypeID identifiers.
- **Auth:** `Authorization: Bearer obx_sk_…` (API) or session (dashboard BFF).
- **Pagination:** cursor/keyset on `(created_at, id)`: `?limit=50&cursor=<opaque>` → `{ "data": [...], "next_cursor": "…" | null }`. Offset pagination is avoided because it is unstable under inserts and slow at depth.
- **Errors:** RFC 9457 `application/problem+json`:

```json
{
  "type": "https://github.com/EshaAam/Outbox/blob/main/docs/errors.md#validation_failed",
  "title": "Request validation failed",
  "status": 400,
  "code": "validation_failed",
  "detail": "event type must match ^[a-z0-9_]+(\\.[a-z0-9_]+){0,4}$",
  "request_id": "req_01jf…",
  "errors": [{ "path": "type", "message": "Invalid format" }]
}
```

| Status | Usage |
|---|---|
| 200 | Successful read / update; idempotent replay of event ingestion (with `Idempotent-Replayed: true`, original status echoed in body) |
| 201 | Resource created (endpoint, API key) |
| 202 | Event accepted; replay accepted (asynchronous) |
| 204 | Deleted / revoked |
| 400 | Malformed JSON, validation failure |
| 401 | Missing/invalid credential |
| 403 | Valid credential, insufficient scope/role |
| 404 | Not found **or belongs to another tenant** |
| 409 | State conflict (replay of in-flight delivery, endpoint disabled) |
| 413 | Payload too large |
| 422 | Idempotency key reused with a different request body; semantically invalid URL (SSRF rule) |
| 429 | Rate limited (`Retry-After`, `RateLimit-Limit/Remaining/Reset`) |
| 503 | Database unavailable (`Retry-After`) |

### 13.2 Endpoint catalogue

| Method & path | Auth / scope | Purpose |
|---|---|---|
| `POST /v1/events` | key: `events:write` | Ingest event |
| `GET /v1/events` | `events:read` | List (`type`, `created_after/before`, cursor) |
| `GET /v1/events/{id}` | `events:read` | Event + payload + delivery summary |
| `GET /v1/events/{id}/deliveries` | `deliveries:read` | Per-endpoint deliveries for event |
| `POST /v1/endpoints` | `endpoints:manage` | Register endpoint (returns secret once) |
| `GET /v1/endpoints`, `GET /v1/endpoints/{id}` | `endpoints:manage` | List / detail (+ health) |
| `PATCH /v1/endpoints/{id}` | `endpoints:manage` | Update URL/policy/description |
| `DELETE /v1/endpoints/{id}` | `endpoints:manage` | Soft delete; pending deliveries cancelled |
| `POST /v1/endpoints/{id}/enable` · `/disable` | `endpoints:manage` | Manual status change |
| `PUT /v1/endpoints/{id}/subscriptions` | `endpoints:manage` | Replace subscription set |
| `GET /v1/endpoints/{id}/subscriptions` | `endpoints:manage` | List subscriptions |
| `POST /v1/endpoints/{id}/secrets/rotate` | session: admin | Rotate signing secret with grace |
| `GET /v1/endpoints/{id}/secrets` | session: admin | Secret metadata (reveal is a separate audited call) |
| `POST /v1/endpoints/{id}/test` | `endpoints:manage` | Send synthetic `outbox.test` event |
| `GET /v1/endpoints/{id}/health` | `endpoints:manage` | Circuit state, recent success rate, latency |
| `GET /v1/deliveries` | `deliveries:read` | List (`status`, `endpoint_id`, `event_type`, time range) |
| `GET /v1/deliveries/{id}` | `deliveries:read` | Detail with state and schedule |
| `GET /v1/deliveries/{id}/attempts` | `deliveries:read` | Attempt history |
| `POST /v1/deliveries/{id}/replay` | `deliveries:replay` | Manual replay (`Idempotency-Key` supported; `?force=true` for succeeded) |
| `GET/POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` | session: admin | Key management (keys cannot manage keys) |
| `GET/PATCH /v1/organization` | session | Org settings |
| `GET/POST/DELETE /v1/organization/members` | session: admin | Membership |
| `POST /v1/auth/login` · `/logout` · `/signup` | public / session | Dashboard identity |
| `GET /v1/stats/overview?window=24h` | session | Dashboard aggregates |
| `GET /v1/system/status` | session | Outbox backlog, queue depth, worker heartbeats, open circuits |
| `GET /healthz` | none | Liveness (process up) |
| `GET /readyz` | none | Readiness: DB reachable (Redis reported, **not required** for API readiness) |
| `GET /metrics` | internal network / basic auth | Prometheus scrape |

### 13.3 Representative payloads

**Ingest:**

```http
POST /v1/events
Authorization: Bearer obx_sk_A1b2C3d4_…
Idempotency-Key: order-8812-created
Content-Type: application/json

{
  "type": "order.created",
  "occurred_at": "2026-12-06T10:15:30Z",
  "data": { "order_id": "8812", "total_cents": 4599, "currency": "USD" }
}
```

```http
HTTP/1.1 202 Accepted
Location: /v1/events/evt_01jf8x5q3mz4t7r0h2k9v6c1ab

{
  "id": "evt_01jf8x5q3mz4t7r0h2k9v6c1ab",
  "type": "order.created",
  "created_at": "2026-12-06T10:15:30.412Z",
  "status": "accepted"
}
```

**What the subscriber receives** (body):

```json
{
  "id": "evt_01jf8x5q3mz4t7r0h2k9v6c1ab",
  "type": "order.created",
  "timestamp": "2026-12-06T10:15:30.412Z",
  "data": { "order_id": "8812", "total_cents": 4599, "currency": "USD" }
}
```

**Create endpoint:**

```json
// POST /v1/endpoints
{
  "url": "https://api.example.com/webhooks/outbox",
  "description": "Fulfilment service",
  "event_types": ["order.*", "payment.completed"],
  "retry_policy": { "max_attempts": 8 },
  "timeout_ms": 10000,
  "max_in_flight": 5
}
// 201 Created
{
  "id": "ep_01jf8y…",
  "url": "https://api.example.com/webhooks/outbox",
  "status": "active",
  "event_types": ["order.*", "payment.completed"],
  "retry_policy": { "max_attempts": 8, "backoff_base_ms": 10000, "backoff_factor": 3,
                    "backoff_max_ms": 21600000, "max_delivery_age_s": 259200 },
  "signing_secret": "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",   // shown once
  "created_at": "2026-12-06T10:20:00Z"
}
```

**Delivery detail:**

```json
{
  "id": "dlv_01jf8z…",
  "event_id": "evt_01jf8x…",
  "endpoint_id": "ep_01jf8y…",
  "status": "retry_scheduled",
  "attempt_count": 3,
  "attempts_remaining": 5,
  "next_attempt_at": "2026-12-06T10:22:14Z",
  "last_response_status": 503,
  "last_error_code": "http_5xx",
  "created_at": "2026-12-06T10:15:30.6Z"
}
```

**Attempt:**

```json
{
  "attempt_number": 3,
  "trigger": "retry",
  "started_at": "2026-12-06T10:20:44.101Z",
  "duration_ms": 812,
  "outcome": "retryable_failure",
  "response_status": 503,
  "response_headers": { "retry-after": "90", "content-type": "text/html" },
  "response_body_excerpt": "<html>Service Unavailable</html>",
  "response_body_truncated": false,
  "error_code": "http_5xx",
  "resolved_ip": "203.0.113.10"
}
```

The OpenAPI 3.1 spec is generated from the Zod contracts and published with the docs.

---

## 14. Dashboard Design

### 14.1 Principles
- **Debugging first:** every list links down to the attempt that explains *why*.
- **Persisted state only:** every view is a query against the API. There are no optimistic "delivered!" states; after a replay the UI shows `pending` until the backend says otherwise.
- **Polling, not WebSockets:** TanStack Query `refetchInterval` (5 s on live views, paused when the tab is hidden). This is sufficient for operational latency and avoids stateful connections on free-tier hosts. SSE is a later upgrade.

### 14.2 Information architecture

| Area | Content | Key interactions |
|---|---|---|
| **Overview** | 24 h/7 d: events ingested, deliveries succeeded/failed/dead, success rate, p50/p95 attempt latency, open circuits, dead-letter count, outbox backlog | Time-window switch; click-through to filtered lists |
| **Events explorer** | Table (type, id, created, delivery summary chips) | Filter by type/time; search by event ID or idempotency key |
| **Event detail** | Payload viewer (JSON, copy), metadata, per-endpoint delivery table | Replay a delivery |
| **Endpoints** | List with health badge (closed/open/half-open, success rate) | Create, enable/disable |
| **Endpoint detail** | Tabs: Settings · Subscriptions · Signing secrets · Deliveries · Health | Edit policy, manage subscriptions, rotate secret (grace period), send test event |
| **Deliveries** | Filterable table (status, endpoint, type, time) | Bulk select (post-MVP bulk replay) |
| **Delivery detail** | State, schedule (`next_attempt_at` countdown), **attempt timeline** (status, duration, error code, headers, body excerpt, resolved IP) | Replay / resend with confirmation |
| **Dead letters** | `status=dead` grouped by endpoint and `dead_reason` | Replay single; bulk later |
| **API keys** | Name, prefix, scopes, last used, created by | Create (show once), revoke |
| **Members & settings** | Members/roles, retention | Invite, change role |
| **System health** | Outbox backlog + oldest age, queue waiting/delayed/active, worker heartbeats, open circuits, Redis status, recent sweeper recoveries | Read-only; links to Grafana when configured |

### 14.3 Auth architecture: Backend-for-Frontend

Browser → Next.js (session cookie, same origin) → Next.js route handlers / server actions → NestJS API (session token in `Authorization`). This avoids cross-site cookie problems when the dashboard and API sit on different free-tier domains (`*.vercel.app` vs another host), keeps tokens out of browser JavaScript, and gives one place for CSRF checks.

---

## 15. Testing and Failure Simulation Strategy

### 15.1 Test pyramid

| Layer | Tooling | Targets |
|---|---|---|
| Unit | Vitest, fast-check (property-based) | Backoff math (bounds, monotonic nominal, jitter range), response classification, Retry-After parsing, signature generation/verification, SSRF IP classification (incl. v4-mapped, NAT64, decimal IPs), pattern matching, state-transition table |
| Integration (DB) | Vitest + **Testcontainers** PostgreSQL | Ingestion tx + idempotency, relay SKIP LOCKED, fan-out uniqueness, claim/fencing SQL, sweeper, retention, immutability trigger, composite FK tenant guards |
| API | Fastify `inject()` against a booted Nest app + Testcontainers | Contracts, status codes, auth/scopes, pagination, problem+json, rate limits |
| Worker | Testcontainers PG + Redis + chaos receiver | End-to-end delivery, retries, breaker, deferral, replay |
| E2E | Docker Compose (CI job) | Full stack smoke: ingest → delivered → visible via API |
| Chaos | Compose + Toxiproxy + failpoints + invariant checker | §15.4 |
| Load | k6 | §16.4 |

**Time control:** an injectable `Clock` and test-tuned policies (base 50 ms backoff) mean tests never sleep for real minutes. Tests use real PostgreSQL, never mocks, for anything involving locking.

### 15.2 Targeted correctness tests

| Test | Method | Assertion |
|---|---|---|
| Ingestion idempotency (concurrent) | 50 parallel POSTs, same key | Exactly 1 event, 1 outbox row; all responses carry the same event ID |
| Idempotency mismatch | Same key, different body | `422` |
| Outbox atomicity | Failpoint throws after event insert, before outbox insert | Neither row exists |
| Concurrent relays | 8 relay loops on 10 000 outbox rows | Every row processed once; `count(deliveries) = expected`; no unique violations surfaced |
| Duplicate job publication | Enqueue the same delivery's job 5× (and with distinct jobIds) | Chaos receiver sees 1 request per attempt number; 1 attempt row |
| Concurrent claim | 20 workers race to claim one delivery | Exactly one `claimed` |
| Fencing | Simulate lease expiry then late finalize | Late finalize rejected; state matches sweeper decision |
| In-flight cap | Endpoint with `max_in_flight=2`, 50 deliveries, slow receiver | Receiver's observed concurrency never > 2 |
| Concurrent replay | 10 parallel replays of one dead delivery | One `202`, nine `409` |
| Tenant isolation matrix | Generated: every route × cross-tenant ID | `404` everywhere; no data in body |
| SSRF suite | URLs resolving to every forbidden range, rebinding DNS stub (public then private), redirect to 169.254.169.254, `0x7f.1`, `[::ffff:127.0.0.1]` | All blocked (`destination_forbidden`), no socket opened to forbidden IP |
| HMAC interop | Sign with ours, verify with the official Standard Webhooks library (and vice versa); tampered body/timestamp/expired timestamp | Pass / fail as expected |
| Circuit breaker | Receiver returns 500 ×5, then 200 | Opens after 5; deferrals consume no attempts; single probe in half-open; closes on success |
| 429 handling | Receiver returns 429 `Retry-After: 3` | Next attempt ≥ 3 s later; other deliveries to the endpoint also paused; breaker not opened |
| Breaker: out-of-order completions | Deterministic interleavings (fast-check generates orderings): attempts claimed in generation *g* complete after the circuit opened (*g+1*); late success during half-open; probe failure racing a late success | Old-generation completions never change breaker state; only the probe moves half-open; result is identical for every interleaving |
| Redirect handling | Receiver returns 301 / 302 / 307 with `Location` | Never followed; delivery `dead` with `redirect_not_followed`; `Location` stored; breaker untouched. With `retry_client_errors=true`: retried, breaker still untouched |
| Prefix matching with `_` | Subscribe `user_profile.*`; ingest `userXprofile.updated` and `user_profile.updated` | Only the second matches (guards against `LIKE` wildcard semantics) |
| Publication: no lock across Redis | Pause Redis (Toxiproxy timeout) during scheduler step 2 while workers claim the same endpoint | Publisher fails fast; `pg_stat_activity` shows no `idle in transaction`; worker claims and replays are never blocked |
| Publication: crash points | Failpoints after step 1, mid step 2, and between steps 2 and 3a | Every delivery published exactly once per attempt number (receiver sees one request per attempt); recovery within lease expiry |
| Partial Redis loss | Delete specific job keys (or `queue.remove(jobId)`) while leaving `outbox:epoch` intact | Reconciler republishes each lost job within the §3 bound; jobs still alive are untouched; no duplicate attempts |
| Failed-before-claim job | Make PG unreachable for the claim of one job (Toxiproxy), then restore | Job removed by `removeOnFail`; reconciler republishes; delivery completes |
| Stale worker vs in-flight cap | Endpoint `max_in_flight=1`, `/delay/60000`; freeze worker A (`SIGSTOP`) past its lease; sweeper reschedules; worker B attempts; resume A | Documents and asserts the **soft** bound: receiver may see 2 concurrent requests during the freeze, never more than 1 + frozen workers; A's finalize is fenced off; DB state consistent |
| Pre-send lease check | Failpoint delays the worker between claim and send until the lease is nearly expired | Attempt recorded `not_sent`, no request reaches the receiver, budget refunded |

### 15.3 Chaos receiver (`apps/chaos-receiver`)

A small Fastify service, deployed only on the private Compose network, whose behaviour is chosen by the **endpoint URL path**, so each Outbox endpoint *is* a scenario:

| Path | Behaviour |
|---|---|
| `/ok` | 200 immediately |
| `/status/{code}` | Return that status (500, 503, 404, 410…) |
| `/rate-limit?retry_after=5` | 429 with `Retry-After` |
| `/delay/{ms}` | Respond after delay |
| `/hang` | Accept connection, never respond (timeout test) |
| `/slow-body` | Send headers, trickle body 1 byte/s |
| `/huge-body` | 10 MB response (size-cap test) |
| `/reset` | Destroy socket mid-response |
| `/malformed` | Write invalid HTTP bytes |
| `/redirect?to=…` | 302 to given URL (SSRF test) |
| `/flaky?fail_rate=0.3&seed=…` | Deterministic pseudo-random failures |
| `/fail-first/{n}` | Fail first *n* requests **per `webhook-id`**, then succeed |
| `/verify` | 200 only if signature valid (uses `packages/webhooks`), else 401 |

It records every received request (`webhook-id`, attempt header, signature validity, arrival time) and exposes `GET /_stats` and `GET /_requests?webhook_id=…`. Tests use these to assert counts, duplicates, concurrency and timing.

### 15.4 Process-level chaos

- **Failpoints:** named injection points compiled into the server, enabled only when `OUTBOX_FAILPOINTS` is set (refused in production): e.g. `relay.after_commit_before_enqueue=exit`, `worker.after_http_before_finalize=exit`, `worker.before_finalize=sleep(90s)`. This deterministically reproduces every row of the §11.5 matrix.
- **Process kills:** `docker kill` / `SIGKILL` of worker and dispatcher containers under steady load.
- **Redis:** `docker pause redis` (unavailable), `redis-cli FLUSHALL` (total loss), restart without AOF, and **partial loss**: delete individual BullMQ job keys while keeping `outbox:epoch`.
- **Network:** Toxiproxy between workers and Redis/PG (latency, timeouts, resets).

### 15.5 Invariant checker

**Test oracle principle.** The checker must never use the system's own current configuration to judge the system's past behaviour. Subscriptions are evaluated at dispatch time (§9.2) and may change afterwards, so "which endpoints *should* have received event E" comes from the **scenario fixture**: each chaos scenario declares its endpoints, subscriptions, any mid-scenario subscription changes with timestamps, and the events it sends. The fixture is the independent oracle, and the system's recorded `matched_pattern`/`fanout_count` are only cross-checked against it.

After every chaos scenario, once the system quiesces, the checker asserts:

1. Every event older than 10 s has `dispatched_at` set, and its outbox row is processed.
2. **Fan-out completeness (against the fixture):** for each event, the set of endpoints with a delivery equals the fixture's expected set for the subscriptions in force at that event's dispatch. Events dispatched inside a declared subscription-change window may match either the old or the new configuration, but must match one of them **exactly**, never a mix or neither. `fanout_count` equals the number of deliveries, and every delivery's `matched_pattern` is a pattern the fixture says that endpoint had at the time.
3. Exactly one delivery per (event, endpoint).
4. Every non-terminal delivery has a future `next_attempt_at`, or is due and has a live BullMQ job or unexpired publish lease. None is `in_flight` with an expired lease, and none is overdue beyond the §3 recovery bound.
5. For each delivery, attempt numbers are `1..attempt_count` with no gaps or duplicates.
6. Every `succeeded` delivery's last attempt has `outcome = success`.
7. Chaos receiver: every `webhook-id` that the DB says succeeded was received **at least once**. Duplicates are counted and reported (expected only in scenarios 9, 10 and 12 of §11.5).
8. No `pg_stat_activity` session was `idle in transaction` for > 1 s during the run (lock-discipline rule).

The checker turns "we think it's reliable" into a reproducible, CI-runnable claim.

### 15.6 CI pipeline (GitHub Actions)

1. Install (pnpm cache) → lint → typecheck → unit tests.
2. Integration + API tests (Testcontainers; Docker available on `ubuntu-latest`).
3. Prisma migration check (`migrate diff` against a fresh DB; fails on drift).
4. Build Docker images; Trivy scan.
5. E2E Compose smoke + a reduced chaos suite (Redis flush, worker kill).
6. Nightly: full chaos suite + short k6 load profile, with results uploaded as artifacts.

---

## 16. Observability and Performance Testing

### 16.1 Correlation and propagation

| ID | Born | Carried through |
|---|---|---|
| `request_id` | API edge (or client `x-request-id`) | Logs of that HTTP request; error responses |
| `trace_id` (W3C `traceparent`) | API edge | Stored in `outbox_messages.traceparent` → relay span **links** to ingestion span (async boundary, so a link rather than a parent) → BullMQ job data → worker span → outbound HTTP span; `delivery_attempts.trace_id` |
| `event_id`, `delivery_id`, `endpoint_id`, `organization_id` | DB | Every log line and span attribute in the pipeline |

Outbound `traceparent` to subscribers is **off by default** (it leaks internal trace IDs to third parties) and can be enabled per endpoint.

A single trace therefore shows: `POST /v1/events` → (link) `relay.fanout` → `scheduler.enqueue` → `worker.deliver` → `HTTP POST api.example.com` (with the retry attempts as separate traces linked to the delivery).

### 16.2 Metrics (Prometheus)

Cardinality rule: **no `organization_id` / `endpoint_id` / `event_type` labels** on Prometheus metrics. Per-tenant and per-endpoint analytics come from PostgreSQL queries (the dashboard), so operator metrics stay cheap and the free-tier series limits are respected.

| Metric | Type | Labels |
|---|---|---|
| `outbox_events_ingested_total` | counter | `result` = created \| idempotent_replay \| rejected |
| `outbox_ingest_duration_seconds` | histogram | |
| `outbox_outbox_backlog` / `outbox_outbox_oldest_age_seconds` | gauge | |
| `outbox_dispatch_lag_seconds` | histogram | (event created → deliveries created) |
| `outbox_deliveries_created_total` | counter | |
| `outbox_delivery_attempts_total` | counter | `outcome`, `status_class` (2xx…5xx, none) |
| `outbox_delivery_attempt_duration_seconds` | histogram | `outcome` (endpoint response latency) |
| `outbox_delivery_first_attempt_lag_seconds` | histogram | (event created → first attempt start) |
| `outbox_delivery_end_to_end_seconds` | histogram | (event created → success) |
| `outbox_deliveries_terminal_total` | counter | `state` = succeeded \| dead \| cancelled, `reason` |
| `outbox_delivery_retries_scheduled_total` | counter | |
| `outbox_delivery_deferrals_total` | counter | `reason` = circuit_open \| in_flight_cap \| throttled |
| `outbox_queue_jobs` | gauge | `state` = waiting \| delayed \| active |
| `outbox_queue_wait_seconds` | histogram | (job due → job started) |
| `outbox_worker_job_duration_seconds` | histogram | (whole job incl. DB) |
| `outbox_circuits_open` / `outbox_circuit_transitions_total` | gauge / counter | `to` |
| `outbox_sweeper_recovered_total` | counter | `kind` = lease_expired \| publish_lease_expired \| reconciler_missing_job \| redis_epoch_reset |
| `outbox_publish_failures_total` | counter | `stage` = add \| confirm |
| `outbox_dead_letter_total` (gauge from DB) | gauge | |
| `outbox_ssrf_blocked_total` | counter | `stage` = registration \| delivery |
| default `process_*`, `nodejs_*`, PG pool stats | | |

### 16.3 Grafana dashboards (provisioned as JSON in `infra/`)

1. **Pipeline overview:** ingest rate, attempt rate by outcome, success ratio, dead-letter rate, end-to-end p50/p95/p99.
2. **Backlogs:** outbox backlog + oldest age, queue waiting/delayed/active, queue wait p95, scheduler high-watermark hits.
3. **Delivery health:** attempt latency heatmap, status-class breakdown, deferrals by reason, open circuits.
4. **Recovery:** sweeper recoveries by kind, Redis epoch resets, relay poison messages.
5. **Runtime:** event-loop lag, heap, CPU, PG pool saturation, HTTP 5xx on API.

**Alerts (examples):** outbox oldest age > 60 s; queue wait p95 > 30 s for 5 min; dead-letter rate spike; sweeper lease recoveries > 0 sustained (workers crashing); readiness failing.

### 16.4 Load testing (k6): method, not results

Benchmark numbers will be **measured and published with hardware/configuration disclosure**, never estimated in advance.

| Scenario | Shape | Measures |
|---|---|---|
| **Ingestion throughput** | `constant-arrival-rate`, ramp 50 → 1 000 req/s until p99 > 250 ms or errors > 1 % | Max sustainable rate; p50/p95/p99; error rate; PG CPU |
| **Fan-out** | 1 event → 10 endpoints (chaos `/ok`) at fixed rate | Dispatch lag, first-attempt lag, attempts/s |
| **Isolation** | 9 healthy endpoints + 1 `/hang` endpoint | Healthy endpoints' first-attempt p95 vs baseline (target < 20 % degradation) |
| **Retry storm** | `/flaky?fail_rate=0.5` | Retry volume, queue depth stability, no unbounded growth |
| **Recovery** | Steady load, `FLUSHALL` Redis at t=5 min | Time to drain backlog; invariant checker passes |
| **Soak** | 1 h at 50 % of max | Memory growth, PG bloat, latency drift |

Pipeline latencies come from Prometheus histograms (not k6, which only sees the ingestion call). Each run produces a report: hardware, versions, config (concurrency, pool sizes), k6 summary, and Grafana screenshots. These reports live in `docs/benchmarks/`.

---

## 17. Free-Tier Deployment Architecture and Limitations

### 17.0 The $0 rule

**Hard constraint: the project must cost nothing to build, test, demo and host.** No paid plans, no paid API tokens, no custom domain purchase, and no service that requires an upgrade to keep working. Concretely:

- **No paid external APIs anywhere in the design.** Outbox calls only subscriber webhooks; there are no LLM, email, SMS or analytics APIs. Email notifications (e.g., "endpoint auto-disabled") are shown in the dashboard instead of sent.
- **Prefer providers that need no credit card.** A provider that requires card verification at signup is flagged in the table below, and any mitigation that requires a paid or pay-as-you-go account is **rejected**, even if it would currently cost $0, because a card on file creates the risk of surprise charges.
- **No custom domain required.** Use free platform subdomains (`*.vercel.app`, `*.onrender.com`) or a free dynamic-DNS name for a VM.
- **Local Docker Compose is the primary, fully featured environment**, and it is free by definition. Hosted deployment is a convenience for reviewers, not a dependency of the project.
- **Software choices are all open source** (NestJS, PostgreSQL, Redis, BullMQ, Prometheus, Grafana, OpenTelemetry, k6, Toxiproxy). GitHub Actions is free for public repositories.

### 17.1 Researched constraints (as of 2026-12; **re-verify before deploying**, because providers change these often)

| Service | Free-tier facts relevant to Outbox | Implication |
|---|---|---|
| **Neon** (Postgres) | 100 CU-hours/project/month, 1 GB storage/project; compute scales to zero after 5 min idle (fixed on Free) | A 0.25 CU compute running 24/7 needs ~182 CU-h, which **exceeds the quota**. Any loop polling more often than every 5 min keeps compute awake. Use only with idle-aware polling and a host that sleeps, or for dev/CI databases. Pooled endpoint = PgBouncer transaction mode (§9.4). |
| **Upstash** (Redis) | ~500K commands/month, ~256 MB; BullMQ is supported, but Upstash's own docs warn BullMQ polls Redis even when idle | 500K/month ≈ 0.19 commands/s. An always-on BullMQ worker plus scheduler **will exhaust this**. Not suitable for 24/7 operation; fine for short demos. |
| **Render** | Free web services spin down after 15 min without inbound traffic; ~1 min spin-up; free Postgres/Key Value are limited/time-bound; background workers are not a free instance type (verify) | A sleeping instance runs **no workers, no retries and no sweeper** until an HTTP request wakes it. Data is safe (Postgres), but deliveries pause. Use the all-in-one role. |
| **Vercel** Hobby | Free, **non-commercial use only** | Good fit for the dashboard (portfolio = non-commercial) |
| **Oracle Cloud Always Free** (Ampere A1) | Reportedly reduced to 2 OCPU / 12 GB RAM (Aug 2026); idle instances (p95 CPU < 20 % over 7 days) **may be reclaimed**; account signup requires card verification; regional capacity varies | Ample capacity for the full Compose stack on one always-on VM. However, **signup requires a credit card**, and the commonly suggested fix for idle reclamation (upgrading to a pay-as-you-go account) **violates the $0 rule** (§17.0). Treat it as optional, and use it only if you're comfortable with card verification on a free account. |
| **Grafana Cloud** Free | Hosted metrics/logs/traces with limited series and retention (verify current limits) | Avoids self-hosting Prometheus/Grafana/Tempo on a small VM |
| **GitHub Actions** | Free for public repositories | CI/CD |

**Key insight:** the free-tier constraints exercise the core design principle directly. Render sleeping, Redis instances without persistence, and Neon suspending compute are all "temporary infrastructure unavailability", and the system's job is to resume from PostgreSQL without loss. The hosted demo is a live demonstration of §11.5.

### 17.2 Deployment topologies

**Local (primary development and demonstration environment):**

```mermaid
flowchart TB
    subgraph compose["docker compose (profiles)"]
        direction LR
        subgraph core[profile: core]
            pg[(postgres:18)]
            rd[(redis:7 AOF, noeviction)]
            api[server ROLES=api]
            disp[server ROLES=dispatcher]
            wk[server ROLES=worker ×2]
            dash[dashboard]
            chaos[chaos-receiver]
        end
        subgraph obs[profile: observability]
            prom[prometheus]
            graf[grafana]
            otel[otel-collector]
            tempo[tempo/jaeger]
        end
        subgraph test[profile: chaos/load]
            toxi[toxiproxy]
            k6[k6]
        end
    end
```

**Hosted Option A, optional "always-on" demo (requires card verification at signup; see §17.0):**

```mermaid
flowchart LR
    V[Vercel Hobby<br/>Next.js dashboard] -- BFF HTTPS --> C
    subgraph VM["Oracle Always Free VM (docker compose)"]
        C[Caddy<br/>auto-TLS] --> A[server ROLES=api]
        D[server ROLES=dispatcher,worker]
        PG[(Postgres 18<br/>daily pg_dump → object storage)]
        R[(Redis AOF)]
        A --> PG
        D --> PG
        D --> R
        A -.-> R
    end
    VM -. OTLP / remote_write .-> G[Grafana Cloud Free]
```

- Everything always on, so retries and the sweeper run on schedule.
- Backups: nightly `pg_dump` to Oracle's Always Free object storage (verify it is included), with a documented restore drill.
- Hostname: a free dynamic-DNS subdomain (no purchased domain), with a Caddy-managed Let's Encrypt certificate.
- Risks: account/capacity availability, idle reclamation, single-VM SPOF. All are acceptable and documented for a portfolio demo.

**Hosted Option B, intermittent free-tier demo:**

Vercel (dashboard) + Render free web service running `OUTBOX_ROLES=api,dispatcher,worker` + Neon (Postgres) + Render Key Value or Upstash (Redis).

- **This is explicitly *not* an always-available service, and the README must not present it as one.** It is described as "an intermittent free-tier demo: the first request after idle can take about a minute, and deliveries and retries are paused while the service sleeps and resume after it wakes."
- **Behaviour:** the service sleeps after 15 min idle, and deliveries/retries pause while it sleeps. The next inbound request (an event ingestion or a dashboard visit) wakes it, and the sweeper and scheduler then catch up from PostgreSQL. A banner on the dashboard explains this.
- External "keep-alive" pingers are **not** recommended: they work against the provider's free-tier intent, and they defeat Neon's scale-to-zero.
- Redis without persistence is acceptable by design (§10.4: epoch detection for total loss, reconciler for partial loss).
- Provider terms (sleep rules, quotas, card requirements, database expiry) are **assumptions to re-check at deployment time**, not facts this design depends on. If a provider changes terms, the demo moves; the architecture doesn't change.

**Recommendation (under the $0 rule):**

1. **Local Compose is the showcase.** Record a demo video and publish benchmark reports, Grafana screenshots and chaos-test output from the local stack. Reviewers can reproduce it with one `docker compose up`, and it costs nothing.
2. **Option B is the default hosted demo** (Vercel + Render + Neon + Render Key Value/Upstash), using only no-card free tiers. It is a convenience for reviewers who want to click around, not the reliability showcase. Sleep behaviour is accepted and explained on the dashboard. Verify at signup time that each provider still needs no card.
3. **Option A is optional.** Use it only if you're comfortable with Oracle's card verification on a free account. Never upgrade to pay-as-you-go.

The same image and configuration work for all three; only environment variables differ.

### 17.3 Resource budget (Option A, one 2 OCPU / 12 GB VM)

| Container | Memory limit (initial) |
|---|---|
| Postgres | 1.5 GB (`shared_buffers` 384 MB) |
| Redis | 256 MB (`maxmemory` 200 MB, noeviction) |
| server (api) | 384 MB |
| server (dispatcher,worker) | 512 MB |
| Caddy | 64 MB |
| otel-collector (if not direct to Grafana Cloud) | 128 MB |

This leaves headroom for local Prometheus/Grafana if Grafana Cloud is not used. Connection budget: Postgres `max_connections=50`; app pools total ≤ 20.

### 17.4 Operational constraints to design for

- **Graceful shutdown:** on SIGTERM, stop taking jobs, finish or abandon in-flight attempts within 10 s (abandoned leases are recovered by the sweeper), and close pools. Free-tier platforms restart processes often.
- **Startup:** run migrations as a separate one-shot command (not on every boot) to avoid races between replicas.
- **Cold starts:** first request after sleep may take > 30 s on Option B; producers should use timeouts plus `Idempotency-Key` retries, which the API supports by design.
- **Log retention** is short on free tiers, so the durable audit trail lives in PostgreSQL (`delivery_attempts`, `audit_logs`), not in logs.

---

## 18. Development Milestones and Dependencies

### 18.1 Sequencing principles

1. **The document is comprehensive; the implementation is incremental.** Each milestone ends with something runnable and tested. Nothing waits for "everything".
2. **Core pipeline first, human identity later.** A seeded organization and API key are enough to build and prove the whole pipeline. Users, sessions, memberships and roles come with the dashboard.
3. **But tenancy is in the data model from the first migration.** Every tenant-owned table gets `organization_id` and composite foreign keys in M0, and the API-key guard resolves the organization from M1. Retrofitting a tenant column and FKs into a populated schema and its queries is one of the most expensive mistakes to undo. Doing it now costs almost nothing, so only the *identity and management* layer is deferred, not tenancy itself.
4. **The delivery state machine grows in layers:** first the basic lifecycle (`pending → in_flight → succeeded | retry_scheduled | dead`), then recovery (leases, sweeper, reconciler), then isolation (cap, breaker, throttle), then operator actions (cancel, replay, auto-disable). Each layer gets its tests before the next starts.
5. **Debuggability early:** a minimal, unstyled, dev-only delivery explorer (event → deliveries → attempts) arrives with the first deliveries in M2, long before the polished dashboard.
6. **Security controls are built into components from the start, with exhaustive testing later.** The SSRF guard is part of the HTTP client from its first line (M3). The full SSRF attack suite and egress hardening come in M7.

### 18.2 Milestones

```mermaid
flowchart LR
    M0[M0 Foundations] --> M1[M1 Ingestion + Outbox]
    M1 --> M2[M2 Fan-out + Queue]
    M2 --> M3[M3 Delivery Engine<br/>basic lifecycle]
    M3 --> M4[M4 Reliability<br/>recovery + isolation]
    M4 --> M5[M5 Dashboard + Identity]
    M3 --> M6[M6 Observability]
    M5 --> M7[M7 Hardening, Load, Deploy]
    M6 --> M7
```

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 Foundations** | pnpm/Turborepo monorepo; Nest app with role entrypoints; Compose (pg, redis); Prisma + first migration (**all tenant tables carry `organization_id` + composite FKs**, `uuid_generate_v7()`); config validation; pino; CI skeleton; ADR template; seed script (one org, one API key) | `docker compose up` boots all roles; CI green |
| **M1 Ingestion + Outbox** | API-key guard (prefix lookup, peppered hash, scopes, resolves org); problem+json errors; `POST/GET /v1/events`; idempotency; outbox table; payload limits; rate limiting with Redis-down fallback | Concurrent idempotency + atomicity tests pass; a second seeded org cannot read the first's events |
| **M2 Fan-out + Queue** | Endpoints + subscriptions API; encrypted endpoint secrets; relay with SKIP LOCKED + `matched_pattern`/`fanout_count`; **publication lease protocol**; scheduler; deterministic job IDs; dev-only delivery explorer | Concurrent-relay test; publication crash-point and "no lock across Redis" tests pass |
| **M3 Delivery Engine (basic lifecycle)** | Worker claim/lease/fencing; SSRF-guarded undici client; Standard Webhooks signing; attempts; response classification; retry policy; `dead` state; chaos receiver (core paths) | End-to-end signed delivery with retries and dead-lettering against the chaos receiver |
| **M4 Reliability** | *Recovery:* sweeper lease recovery, epoch + publication reconciler, pre-send lease check, failpoints, invariant checker, full §11.5 matrix. *Isolation:* in-flight cap, generation-aware circuit breaker, 429 throttle. *Operator actions:* cancellation, single replay, auto-disable, test events | All §11.5 scenarios and §15.2 tests green in CI; **§18.3 demo script runs end to end** |
| **M5 Dashboard + Identity** | Users, sessions, memberships/roles, BFF auth; full §14.2 UI (bulk ops excluded); cross-tenant test matrix over all routes | Operator can diagnose a failing endpoint end-to-end from the UI |
| **M6 Observability** | Metrics, OTel tracing across async boundaries, Grafana dashboards + alerts, system-status API | One trace spans ingestion → delivery; dashboards provisioned |
| **M7 Hardening, Load, Deploy** | Full SSRF attack suite + egress hardening; k6 suites + benchmark reports; security review pass; Option B deployment ($0, no card); backup/restore drill; README, architecture docs; demo video recorded on the local stack | Published, reproducible benchmark report; intermittent public demo at $0 |
| **Stretch** | Bulk replay, RLS, opt-in ordering, per-tenant fair queuing, custom headers, event-type registry + JSON Schema validation, TypeScript SDK generated from OpenAPI, SSE live updates, partitioning | n/a |

**Critical path:** M1 → M2 → M3 → M4. The reliability story is only demonstrable once M4's chaos scenarios pass, so build the chaos receiver and invariant checker *with* the engine, not after it.

### 18.3 The demonstration script (portfolio centrepiece)

The strongest demonstration of Outbox is a reproducible local run of this script, recorded as a short video and also runnable by any reviewer with `docker compose up` plus one command:

1. Start the full stack locally (core + observability profiles).
2. Submit an event with an `Idempotency-Key`; submit it again and show the idempotent replay.
3. Show it fanned out to three endpoints on the chaos receiver, with `matched_pattern` explaining why each received it.
4. Point one endpoint at `/status/500`: show automatic retries with backoff in the attempt timeline, then the circuit opening.
5. Point another at `/rate-limit`: show `Retry-After` honoured and the endpoint paused as a whole.
6. Kill a worker (`docker kill`) during a delivery to `/delay/10000`: show the lease expiring, the `unknown` attempt, and the retry.
7. `FLUSHALL` Redis under load: show the epoch reset and the queue rebuilt from PostgreSQL. Then delete individual job keys and show the reconciler catching partial loss.
8. Fix the failing endpoint and replay its dead deliveries.
9. Run the invariant checker: zero lost events, duplicates counted and explained, no lock held across network I/O.
10. Show the Grafana panels for the same run: backlog spike, recovery, latency.

This shows the system's behaviour under failure, which a hosted URL returning `200` can't.

---

## 19. Architectural Trade-offs and Open Decisions

### 19.1 Decisions made (with alternatives)

| # | Decision | Alternatives considered | Why this choice | Revisit when |
|---|---|---|---|---|
| D1 | **BullMQ as job transport; PostgreSQL as scheduler of record** | (a) PostgreSQL-only queue (`SKIP LOCKED` claim loop, or pg-boss/graphile-worker); (b) BullMQ as source of truth | (a) is honestly simpler and would remove the Redis dual-write entirely. BullMQ is kept because it offloads high-frequency polling from Postgres (which matters on Neon's compute-hour budget), gives cheap short-horizon delays and worker distribution, and makes the dual-write recovery problem *visible and demonstrated*. (b) violates the durability goal. A `JobTransport` interface keeps option (a) a contained swap. | Redis becomes the operational pain point |
| D2 | **Two-stage outbox** (outbox → deliveries → queue) | Fan-out at ingestion; events table as outbox | O(1) ingestion; fan-out retries isolated from client latency; small hot outbox table | n/a |
| D3 | **Application-managed retries** | BullMQ `attempts/backoff` | Durable retry state, Retry-After, deferral without consuming attempts (§10.5) | n/a |
| D4 | **Adaptive polling + in-process kick** | LISTEN/NOTIFY | Works through poolers; NOTIFY still needs polling as a backstop | Latency SLO tightens |
| D5 | **Breaker and concurrency state in PostgreSQL, under a row lock** | Redis semaphores; per-process in-memory breakers | Shared, durable, self-healing (lease-derived counts); in-memory breakers are inconsistent across workers | One endpoint needs > a few hundred claims/s |
| D6 | **Standard Webhooks signing** | Custom `X-Outbox-Signature` scheme | Interoperable, has existing verifier libraries, rotation built in | n/a |
| D7 | **No ordering guarantee** | Per-endpoint FIFO; per-key ordering | Retries and isolation fundamentally conflict with order (§11.6) | User demand; opt-in per-key mode designed |
| D8 | **Prisma + hand-written SQL for hot paths** | Kysely or Drizzle everywhere | Prisma is what the brief proposes and is excellent for schema/migrations/CRUD; the ~10 concurrency-critical queries are clearer as reviewed SQL anyway. *Honest note:* Kysely would give type-safe SQL throughout with less abstraction mismatch; reasonable if Prisma friction appears in M1–M3. | Raw SQL share exceeds ~30 % of queries |
| D9 | **Zod contracts** instead of class-validator | class-validator DTOs | Shared with dashboard, OpenAPI generation, single source of truth | n/a |
| D10 | **App-level tenant scoping + composite FKs; RLS later** | RLS from day one | RLS + pooling + Prisma adds friction early; FK + tests give strong guarantees | Before any multi-team/real-customer use |
| D11 | **`dead` as a state, not a DLQ table** | Separate dead-letter table | No copying, full history preserved, one index | n/a |
| D12 | **Polling dashboard** | WebSockets/SSE | Stateless, free-tier friendly, sufficient freshness | Live-tail feature |
| D13 | **Single shared queue** | Per-endpoint or per-tenant queues | OSS BullMQ has no per-key groups (Pro feature); caps + breakers give endpoint isolation; tenant fairness measured first | Measured cross-tenant queue-wait unfairness |
| D14 | **Publication lease protocol** (claim → commit → publish → confirm) | Hold `FOR UPDATE` locks while calling Redis (v0.1); fire-and-forget publish with periodic blind re-publish | No lock or transaction across network I/O; crash at any step is recovered by lease expiry; the confirm step lets recovery target only unconfirmed or provably missing jobs instead of blindly re-publishing | n/a |
| D15 | **Two-layer Redis-loss detection:** epoch (total) + reconciler (partial) | Epoch only (v0.1); periodic full Redis↔PG diff | Epoch is O(1) for the common case (restart without persistence). The reconciler checks only *overdue* deliveries, so its cost is near zero when healthy. A full diff costs O(all pending) on every cycle. | n/a |
| D16 | **3xx = permanent failure by default** | Retry like 5xx (v0.1) | A redirect signals a wrong configured URL; retrying can't fix it, and it wasted ~15 h of attempts. Fast, explicit feedback ("redirects to X") is better. `retry_client_errors` exists for unusual endpoints. | n/a |
| D17 | **Tenancy in schema from M0; human identity deferred to M5** | Full auth/orgs first (v0.1); single-tenant first, tenancy retrofitted later | Retrofitting `organization_id` + FKs is expensive; users/sessions/roles are not needed to prove the pipeline | n/a |

### 19.2 Decision register (reviewed in v0.2)

| # | Question | Options | Decision | Status |
|---|---|---|---|---|
| O1 | Retry 3xx and non-429 4xx responses? | (a) Never; (b) always (Stripe/Svix-like); (c) per-endpoint toggle | (c): `retry_client_errors`, default **off**, covering 3xx and 4xx except 429 (always retried) and 410 (always permanent). Toggled-on retries never count toward the breaker. | **Decided** |
| O2 | Dashboard identity | (a) Own email/password + sessions; (b) GitHub OAuth (Auth.js); (c) Clerk | (a) first (M5); (b) later as an add-on for the hosted demo | **Decided** |
| O3 | Public hosted demo access | Open signup / invite-only / GitHub OAuth + quotas / read-only seeded demo org | **Read-only seeded demo org** for reviewers; signup restricted (invite or GitHub OAuth with tight quotas). Never anonymous outbound HTTP. | **Decided** |
| O4 | Hosting | Local-only vs Option B (Render + Neon, no card) vs Option A (Oracle VM, card verification) | Local Compose is the showcase; Option B as an *intermittent* hosted demo; Option A only if card verification is acceptable; never a paid upgrade (§17.0) | **Decided** (provider terms re-verified at deploy time) |
| O5 | PostgreSQL major version | 17 vs 18 | **17-compatible implementation**; `uuid_generate_v7()` wrapper uses native `uuidv7()` on 18 | **Decided** |
| O6 | Event payload encryption at rest (application-level) | Rely on disk encryption vs encrypt `payload` with tenant keys | Disk encryption for MVP; app-level encryption is a documented extension (breaks payload search/filtering) | Decided for MVP |
| O7 | Should `webhook-id` change on manual **resend**? | Same ID vs new ID | Same ID by default. If the subscriber failed, it never recorded the ID, so the replay is processed; if it already processed the event, its dedup correctly ignores the replay. A "force reprocess" mode would need a new ID; defer until requested. | **Decided** |
| O8 | Auto-disable threshold | 5 days continuous failure vs configurable | 5 days fixed for MVP, dashboard warning at 24 h | Decided for MVP |
| O9 | Store subscriber response bodies? | Always / never / per-endpoint | Store ≤ 4 KiB by default with header allow-list; per-endpoint opt-out (§12.7) | **Decided** |
| O10 | Breaker semantics under concurrent completions | Ignore / start-order / completion-order + generations | Completion order + generations + probe-only half-open (§11.4) | **Decided** |

### 19.3 Explicitly rejected for this project

Kubernetes, Kafka, multi-region, consensus systems, separate microservices, custom brokers, multiple backend languages, billing. None of them would improve the correctness properties this project exists to demonstrate, and each would add operational surface that free-tier hosting cannot support.

### 19.4 Known limits of the guarantees

Each guarantee in this document has a boundary. They are listed together so nobody (including the author in an interview) overstates them:

| Guarantee | Precise boundary |
|---|---|
| No acknowledged event is lost | …as long as PostgreSQL's committed data survives. RPO equals the database's backup/PITR window. |
| At-least-once delivery | Duplicate HTTP requests are possible when a worker dies or freezes after sending (§11.5 #9, #10, #12). Subscribers must deduplicate on `webhook-id`. |
| `max_in_flight` per endpoint | Bounds active **database claims**. Actual concurrent requests at the subscriber can briefly exceed it by the number of workers frozen past their lease (§10.3). |
| Redis-loss recovery | Total loss is detected within one sweeper cycle. Partial loss is detected only once the affected delivery is overdue by the 30 s grace, so recovery is bounded relative to the *due time*, not the moment of loss (§10.4). |
| Circuit breaker | Shared and deterministic across workers, but it reacts to *completed* attempts. Up to `max_in_flight` requests can already be in flight when it opens. |
| Fan-out | Matches subscriptions as of dispatch time. Events dispatched while subscriptions are being edited may match either version (§9.2). |
| Ordering | None (§11.6). |
| Tenant isolation | Enforced by application scoping + composite FKs + tests, not by the database (RLS deferred, D10). |
| SSRF protection | Covers URL parsing, DNS pinning, IP ranges and redirects in-process. There is no network-level egress isolation until the deferred egress proxy (§12.5 item 7). |

A design document is a set of hypotheses until the implementation and tests prove them. §15 says how each claim above will be tested.

---

## 20. Appendix: References

- Standard Webhooks specification: https://www.standardwebhooks.com/ · https://github.com/standard-webhooks/standard-webhooks
- Transactional outbox pattern: https://microservices.io/patterns/data/transactional-outbox.html
- PostgreSQL `SELECT … FOR UPDATE SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
- RFC 9457 Problem Details for HTTP APIs: https://www.rfc-editor.org/rfc/rfc9457
- IETF draft: The Idempotency-Key HTTP Header Field: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
- AWS Architecture Blog, "Exponential Backoff and Jitter": https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
- TypeID: https://github.com/jetify-com/typeid
- OWASP SSRF Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
- BullMQ documentation: https://docs.bullmq.io/
- Free-tier sources consulted (2026-12; re-verify before deployment):
  - Neon free plan limits: https://neon.com/faqs/free-plan-limits-and-quotas · https://neon.com/docs/introduction/plans
  - Upstash Redis billing and BullMQ integration: https://upstash.com/docs/redis/overall/billing · https://upstash.com/docs/redis/integrations/bullmq
  - Render free instances: https://render.com/docs/free
  - Oracle Cloud Always Free resources: https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm · InfoQ report on 2026 limit changes: https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/
