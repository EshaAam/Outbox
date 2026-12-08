import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { decodeTypeId, encodeTypeId, TypeIdError, uuidFromTypeId } from './typeid.js';

interface ValidVector {
  name: string;
  typeid: string;
  prefix: string;
  uuid: string;
}
interface InvalidVector {
  name: string;
  typeid: string;
  description: string;
}

function vectors<T>(file: string): T[] {
  return JSON.parse(
    readFileSync(new URL(`./typeid-vectors/${file}`, import.meta.url), 'utf8'),
  ) as T[];
}

const VALID = vectors<ValidVector>('valid.json');
const INVALID = vectors<InvalidVector>('invalid.json');

describe('TypeID against the official spec vectors', () => {
  it('loads a non-trivial number of vectors', () => {
    expect(VALID.length).toBeGreaterThan(5);
    expect(INVALID.length).toBeGreaterThan(10);
  });

  it.each(VALID.map((v) => [v.name, v]))('encodes valid vector "%s"', (_name, vector) => {
    expect(encodeTypeId(vector.prefix, vector.uuid)).toBe(vector.typeid);
  });

  it.each(VALID.map((v) => [v.name, v]))('decodes valid vector "%s"', (_name, vector) => {
    expect(decodeTypeId(vector.typeid)).toEqual({ prefix: vector.prefix, uuid: vector.uuid });
  });

  it.each(INVALID.map((v) => [v.name, v]))('rejects invalid vector "%s"', (_name, vector) => {
    expect(() => decodeTypeId(vector.typeid)).toThrow(TypeIdError);
  });
});

describe('uuidFromTypeId', () => {
  const uuid = '01890a5d-ac96-774b-bcce-b302099a8057';
  const evt = encodeTypeId('evt', uuid);

  it('returns the UUID for the expected prefix', () => {
    expect(uuidFromTypeId('evt', evt)).toBe(uuid);
  });

  it.each([
    ['another prefix', encodeTypeId('ep', uuid)],
    ['no prefix', encodeTypeId('', uuid)],
    ['garbage', 'evt_not-a-typeid'],
    ['a raw UUID', uuid],
    ['empty', ''],
  ])('returns undefined for %s', (_label, value) => {
    expect(uuidFromTypeId('evt', value)).toBeUndefined();
  });

  it('round-trips random UUIDs', () => {
    for (let i = 0; i < 1000; i++) {
      const random = crypto.randomUUID();
      expect(uuidFromTypeId('evt', encodeTypeId('evt', random))).toBe(random);
    }
  });
});

describe('encodeTypeId input checks', () => {
  it('rejects an invalid prefix or UUID', () => {
    expect(() => encodeTypeId('Evt', '00000000-0000-0000-0000-000000000000')).toThrow(TypeIdError);
    expect(() => encodeTypeId('evt', 'not-a-uuid')).toThrow(TypeIdError);
  });
});
