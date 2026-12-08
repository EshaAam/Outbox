# Outbox API errors

Every error response is [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details with `Content-Type: application/problem+json`:

```json
{
  "type": "https://github.com/EshaAam/Outbox/blob/main/docs/errors.md#validation_failed",
  "title": "Request validation failed",
  "status": 400,
  "code": "validation_failed",
  "detail": "type is invalid",
  "request_id": "req_6f1c2b0e-…",
  "errors": [{ "path": "type", "message": "Invalid format" }]
}
```

- **`code`** is the stable, machine-readable identifier. Branch on it, not on `title` or `detail`, which may be reworded.
- **`request_id`** matches the `x-request-id` response header. Quote it when reporting a problem. If you send a short `x-request-id` (letters, digits and `. _ : -`, at most 128 characters), Outbox reuses it; otherwise it generates one.
- **`detail`** and **`errors`** appear only when they add information. `errors[].path` points at the offending request field.

The code catalogue lives in [`apps/server/src/http/errors.ts`](../apps/server/src/http/errors.ts); this page documents it. Codes are added as features arrive.

## bad_request

**400.** The request was rejected for a reason without a more specific code.

## malformed_json

**400.** The body isn't valid JSON, or it's empty while `Content-Type: application/json` was sent.

## validation_failed

**400.** The JSON is well-formed but breaks the endpoint's rules. `errors` lists each problem with its field path.

## invalid_cursor

**400.** The `cursor` query parameter isn't one this API returned, for example because it was truncated or edited. Cursors are opaque: pass back the `next_cursor` from the previous page unchanged, or start again without one.

## invalid_credentials

**401.** The request has no valid API key: the `Authorization` header is missing, malformed, or names a key that is unknown, revoked or expired. The response carries `WWW-Authenticate: Bearer`. Every invalid key gets the same answer on purpose, so responses don't reveal which keys exist. Send `Authorization: Bearer obx_sk_…`.

## insufficient_scope

**403.** The API key is valid but lacks a scope this endpoint requires. `detail` names the missing scope. Scopes: `events:write`, `events:read`, `endpoints:manage`, `deliveries:read`, `deliveries:replay`.

## not_found

**404.** No such route or resource. This is also the answer for a resource that belongs to another organization, and for a malformed ID, so responses never reveal which IDs exist.

## payload_too_large

**413.** The request body exceeds 256 KiB (enforced while the body is read, before it's parsed), or an event's `data` exceeds 256 KiB when serialized as JSON. The second can happen with a smaller body, because serialization can grow values (e.g. `1e20` becomes `100000000000000000000`).

## unsupported_media_type

**415.** The `Content-Type` isn't accepted by this endpoint. JSON endpoints expect `application/json`.

## idempotency_key_reused

**422.** The `Idempotency-Key` was already used in your organization for a **different** request. Nothing was created. A retry of the *same* request (same `type`, `data` and `occurred_at`; key order and whitespace don't matter) isn't an error: it returns `200` with the original event and `Idempotent-Replayed: true`. Use a new key for a new event. Keys are 1–255 visible ASCII characters, are scoped to your organization, and stay reserved for as long as the event is retained.

## rate_limited

**429.** Too many `POST /v1/events` requests in the current minute, from this API key or from your organization as a whole. Every authenticated request counts, including invalid ones. Wait `Retry-After` seconds before retrying; sending the same `Idempotency-Key` makes that retry safe. Every response on this endpoint carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`, showing whichever limit is closer to running out.

## internal_error

**500.** An unexpected server-side failure. The response deliberately contains no details; they're logged under the `request_id`. Retrying with the same `Idempotency-Key` is safe where the endpoint supports one.
