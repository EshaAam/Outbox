/**
 * TypeID v0.3.0 (https://github.com/jetify-com/typeid/tree/main/spec): a
 * type prefix plus a UUID in 26 characters of lowercase Crockford base32, e.g.
 * `evt_01h5fskfsk4fpeqwnsyz5hj55t`. Storage stays `uuid`; the prefix is added
 * and checked only at the API boundary (design §7.1).
 *
 * Implemented in-house (plan decision M1-D2): the algorithm is small and
 * fixed, and typeid.test.ts runs it against the spec's official vectors.
 */

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const SUFFIX_LENGTH = 26;
// Empty, or 1–63 of [a-z_] that start and end with a letter.
const PREFIX = /^(?:[a-z](?:[a-z_]{0,61}[a-z])?)?$/;
const SUFFIX = /^[0-7][0-9abcdefghjkmnpqrstvwxyz]{25}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TypeIdError extends Error {
  override readonly name = 'TypeIdError';
}

export function encodeTypeId(prefix: string, uuid: string): string {
  if (!PREFIX.test(prefix)) throw new TypeIdError(`invalid TypeID prefix: ${prefix}`);
  if (!UUID.test(uuid)) throw new TypeIdError('invalid UUID');

  // 128 bits, with two zero bits implied on the left: 26 groups of 5 bits.
  let value = BigInt(`0x${uuid.replaceAll('-', '')}`);
  const suffix: string[] = [];
  for (let i = 0; i < SUFFIX_LENGTH; i++) {
    suffix.unshift(ALPHABET.charAt(Number(value & 31n)));
    value >>= 5n;
  }
  return prefix === '' ? suffix.join('') : `${prefix}_${suffix.join('')}`;
}

export function decodeTypeId(typeId: string): { prefix: string; uuid: string } {
  // The suffix never contains '_', so the last '_' is the separator.
  const separator = typeId.lastIndexOf('_');
  if (separator === 0) throw new TypeIdError('separator without a prefix');
  const prefix = separator === -1 ? '' : typeId.slice(0, separator);
  const suffix = separator === -1 ? typeId : typeId.slice(separator + 1);

  if (!PREFIX.test(prefix)) throw new TypeIdError('invalid TypeID prefix');
  // The first character carries only 3 bits, so it can't exceed 7 (overflow).
  if (!SUFFIX.test(suffix)) throw new TypeIdError('invalid TypeID suffix');

  let value = 0n;
  for (const char of suffix) value = (value << 5n) | BigInt(ALPHABET.indexOf(char));
  const hex = value.toString(16).padStart(32, '0');
  return {
    prefix,
    uuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  };
}

/**
 * The UUID inside a TypeID with the expected prefix, or undefined for anything
 * else: a malformed ID, another prefix, or not a string. API handlers answer
 * undefined with 404, the same as for an ID that doesn't exist (M1-D7).
 */
export function uuidFromTypeId(expectedPrefix: string, value: string): string | undefined {
  try {
    const { prefix, uuid } = decodeTypeId(value);
    return prefix === expectedPrefix ? uuid : undefined;
  } catch {
    return undefined;
  }
}

/** Public ID prefixes (design §7.1). */
export const ID_PREFIX = {
  event: 'evt',
  endpoint: 'ep',
  delivery: 'dlv',
  apiKey: 'key',
} as const;
