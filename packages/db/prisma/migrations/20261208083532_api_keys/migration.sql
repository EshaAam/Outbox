-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "organization_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "lookup_prefix" TEXT NOT NULL,
    "key_hash" BYTEA NOT NULL,
    "scopes" TEXT[],
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "last_used_at" TIMESTAMPTZ(6),

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_lookup_prefix_key" ON "api_keys"("lookup_prefix");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_organization_id_id_key" ON "api_keys"("organization_id", "id");

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Rules Prisma can't express, enforced by the database itself (design §7.3).
ALTER TABLE "api_keys"
  -- Every key has at least one scope, and only known scopes.
  ADD CONSTRAINT "api_keys_scopes_check" CHECK (
    scopes IS NOT NULL
    AND cardinality(scopes) > 0
    AND scopes <@ ARRAY['events:write', 'events:read', 'endpoints:manage',
                        'deliveries:read', 'deliveries:replay']::text[]
  ),
  -- The public part of obx_sk_<lookup_prefix>_<secret>.
  ADD CONSTRAINT "api_keys_lookup_prefix_check" CHECK (lookup_prefix ~ '^[0-9A-Za-z]{8}$'),
  -- HMAC-SHA256 output.
  ADD CONSTRAINT "api_keys_key_hash_check" CHECK (octet_length(key_hash) = 32),
  ADD CONSTRAINT "api_keys_name_check" CHECK (char_length(name) BETWEEN 1 AND 100);
