-- Fixes events_request_hash_check from the previous migration.
--
-- It read `idempotency_key IS NULL OR octet_length(request_hash) = 32`. With a
-- key but no hash, octet_length(NULL) is NULL, the whole expression is NULL, and
-- a CHECK treats NULL as satisfied, so keyed events without a hash slipped
-- through. Found by events.constraints.test.ts. Fixed in a new migration rather
-- than by editing the applied one.
ALTER TABLE "events" DROP CONSTRAINT "events_request_hash_check";
ALTER TABLE "events"
  ADD CONSTRAINT "events_request_hash_check" CHECK (
    idempotency_key IS NULL
    OR (request_hash IS NOT NULL AND octet_length(request_hash) = 32)
  );
