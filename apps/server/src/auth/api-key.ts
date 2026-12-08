import { createHmac, randomBytes } from 'node:crypto';

/** The scopes an API key can hold (design §7.3). Mirrors the DB CHECK constraint. */
export const API_KEY_SCOPES = [
  'events:write',
  'events:read',
  'endpoints:manage',
  'deliveries:read',
  'deliveries:replay',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const LOOKUP_PREFIX_LENGTH = 8;
const SECRET_LENGTH = 32; // 32 × log2(62) ≈ 190 bits of entropy

// obx_sk_<lookup prefix>_<secret>. The fixed, recognizable prefix lets secret
// scanners (e.g. GitHub push protection) spot leaked keys.
const KEY_FORMAT = /^obx_sk_([0-9A-Za-z]{8})_[0-9A-Za-z]{32}$/;

/**
 * Uniformly random base62 string. Rejection sampling: bytes ≥ 248 (= 4 × 62)
 * are discarded, so `byte % 62` has no modulo bias toward the first symbols.
 */
export function randomBase62(length: number): string {
  let result = '';
  while (result.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248) result += BASE62.charAt(byte % 62);
      if (result.length === length) break;
    }
  }
  return result;
}

export interface GeneratedApiKey {
  /** The full key. Shown to the user once, never stored. */
  readonly key: string;
  readonly lookupPrefix: string;
}

export function generateApiKey(): GeneratedApiKey {
  const lookupPrefix = randomBase62(LOOKUP_PREFIX_LENGTH);
  return { key: `obx_sk_${lookupPrefix}_${randomBase62(SECRET_LENGTH)}`, lookupPrefix };
}

/** Returns the lookup prefix of a well-formed key, or undefined. */
export function parseApiKey(candidate: string): string | undefined {
  return KEY_FORMAT.exec(candidate)?.[1];
}

/** Extracts the token from `Authorization: Bearer <token>`. */
export function parseBearer(header: string | undefined): string | undefined {
  const match = /^Bearer ([^\s]+)$/i.exec(header ?? '');
  return match?.[1];
}

/**
 * HMAC-SHA256 keyed with a server-side pepper. Keys carry ~190 bits of
 * entropy, so a slow password hash would add latency to every request without
 * adding security; the pepper means a database dump alone can't be used to
 * test guesses offline (design §7.3).
 */
export function hashApiKey(key: string, pepper: string): Buffer {
  return createHmac('sha256', pepper).update(key).digest();
}

export function isApiKeyScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(value);
}
