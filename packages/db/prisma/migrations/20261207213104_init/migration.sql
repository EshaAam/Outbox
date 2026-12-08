-- uuid_generate_v7(): time-ordered RFC 9562 UUIDv7 primary keys (design §7.1, O5).
--
-- All SQL calls this function, never a version-specific one, so the schema runs
-- on PostgreSQL 17 and 18 alike. The body is chosen when the migration runs:
--   * PG18+: a thin wrapper around the native uuidv7(), which is also strictly
--     monotonic within a session.
--   * PG17: 48-bit Unix milliseconds, then version 7, then 12 bits of
--     sub-millisecond time, then 62 random bits (method 3 of RFC 9562 §6.2).
--     IDs created at least ~1 µs apart sort in creation order. Two IDs from the
--     same microsecond sort randomly, and a backwards wall-clock step can break
--     the order. Nothing relies on strict monotonicity: pagination orders by
--     (created_at, id) and uses the id only as a tiebreaker.
--
-- Dynamic SQL is required because PG17 refuses to create a SQL function whose
-- body calls a function it doesn't have (uuidv7).
DO $migration$
BEGIN
  IF current_setting('server_version_num')::int >= 180000 THEN
    EXECUTE $fn$
      CREATE FUNCTION uuid_generate_v7() RETURNS uuid
      LANGUAGE sql VOLATILE
      AS 'SELECT uuidv7()'
    $fn$;
  ELSE
    EXECUTE $fn$
      CREATE FUNCTION uuid_generate_v7() RETURNS uuid
      LANGUAGE plpgsql VOLATILE
      AS $body$
      DECLARE
        -- extract(epoch) is numeric with microsecond precision, so this is exact.
        unix_us bigint := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
        unix_ms bigint := unix_us / 1000;
        -- The microseconds within the millisecond, scaled to 12 bits (0..4095).
        sub_ms  int    := ((unix_us % 1000) * 4096 / 1000)::int;
        -- Random bytes with the RFC variant bits (10xx) already set in byte 8.
        bytes   bytea  := uuid_send(gen_random_uuid());
      BEGIN
        -- Bytes 0-5: big-endian Unix milliseconds (the low 6 bytes of int8).
        bytes := overlay(bytes PLACING substring(int8send(unix_ms) FROM 3) FROM 1 FOR 6);
        -- Bytes 6-7: version nibble 0111, then the 12 sub-millisecond bits.
        bytes := set_byte(bytes, 6, 112 | (sub_ms >> 8));
        bytes := set_byte(bytes, 7, sub_ms & 255);
        RETURN encode(bytes, 'hex')::uuid;
      END
      $body$
    $fn$;
  END IF;
END
$migration$;

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");
