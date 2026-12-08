import type { EventPosition } from '@outbox/db';

import { ApiError } from '../http/errors.js';

const MICROS = /^\d{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Opaque to clients: base64url of the last row's exact position. It isn't
 * signed: every query is filtered by the caller's organization, so a
 * hand-edited cursor can only move the caller around inside their own data.
 */
export function encodeCursor(position: EventPosition): string {
  return Buffer.from(JSON.stringify({ t: position.createdAtMicros, i: position.id })).toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): EventPosition {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      'i' in decoded &&
      't' in decoded &&
      typeof decoded.t === 'string' &&
      typeof decoded.i === 'string' &&
      MICROS.test(decoded.t) &&
      UUID.test(decoded.i)
    ) {
      return { createdAtMicros: decoded.t, id: decoded.i };
    }
  } catch {
    // Not base64url JSON: falls through to the same answer as a wrong shape.
  }
  throw new ApiError(
    'invalid_cursor',
    'The cursor is not one this API returned; start again without a cursor.',
  );
}
