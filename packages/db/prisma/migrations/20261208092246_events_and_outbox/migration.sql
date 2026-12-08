-- CreateTable
CREATE TABLE "events" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "organization_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "payload_bytes" INTEGER NOT NULL,
    "idempotency_key" TEXT,
    "request_hash" BYTEA,
    "api_key_id" UUID NOT NULL,
    "occurred_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_messages" (
    "id" BIGINT GENERATED ALWAYS AS IDENTITY,
    "kind" TEXT NOT NULL,
    "organization_id" UUID NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "events_organization_id_created_at_id_idx" ON "events"("organization_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "events_organization_id_idempotency_key_key" ON "events"("organization_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "events_organization_id_id_key" ON "events"("organization_id", "id");

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_organization_id_api_key_id_fkey" FOREIGN KEY ("organization_id", "api_key_id") REFERENCES "api_keys"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_organization_id_aggregate_id_fkey" FOREIGN KEY ("organization_id", "aggregate_id") REFERENCES "events"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Rules Prisma can't express, enforced by the database itself (design §7.3).
ALTER TABLE "events"
  -- Lowercase dot-separated segments, at most 5 (e.g. "order.created").
  ADD CONSTRAINT "events_event_type_check" CHECK (
    event_type ~ '^[a-z0-9_]+(\.[a-z0-9_]+){0,4}$' AND char_length(event_type) <= 200
  ),
  -- The producer's "data" is always a JSON object.
  ADD CONSTRAINT "events_payload_object_check" CHECK (jsonb_typeof(payload) = 'object'),
  -- 256 KiB, the API's payload limit (design §12.6).
  ADD CONSTRAINT "events_payload_bytes_check" CHECK (payload_bytes BETWEEN 2 AND 262144),
  ADD CONSTRAINT "events_idempotency_key_check" CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
  -- A key without its request hash couldn't detect "same key, different body".
  ADD CONSTRAINT "events_request_hash_check" CHECK (
    idempotency_key IS NULL OR octet_length(request_hash) = 32
  );

ALTER TABLE "outbox_messages"
  ADD CONSTRAINT "outbox_messages_kind_check" CHECK (kind IN ('event.created'));
