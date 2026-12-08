import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

// Inbound IDs are echoed into headers and logs, so only a short, safe charset is
// accepted; anything else (CR/LF, quotes, very long values) is replaced.
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && SAFE_REQUEST_ID.test(header)
    ? header
    : `req_${randomUUID()}`;
}

/**
 * Fastify's genReqId. Storing the ID on the raw request makes pino-http reuse
 * it (pino-http keeps an existing `req.id`), so the response header, the
 * problem body and every log line carry the same ID.
 */
export function assignRequestId(raw: IncomingMessage): string {
  const id = requestIdFrom(raw.headers['x-request-id']);
  raw.id = id;
  return id;
}
