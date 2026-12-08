import { randomBytes, randomUUID } from 'node:crypto';

import type pg from 'pg';

export interface OrgWithKey {
  readonly organizationId: string;
  readonly apiKeyId: string;
}

/**
 * A fresh organization plus one API key row, inserted with raw SQL. Each call
 * uses unique names, so tests sharing a database never collide.
 */
export async function createOrgWithKey(pool: pg.Pool): Promise<OrgWithKey> {
  const suffix = randomUUID().slice(0, 8);
  const { rows: org } = await pool.query<{ id: string }>(
    'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text',
    [`Org ${suffix}`, `org-${suffix}`],
  );
  const organizationId = org[0]?.id;
  if (organizationId === undefined) throw new Error('organization insert returned no row');
  const { rows: key } = await pool.query<{ id: string }>(
    `INSERT INTO api_keys (organization_id, name, lookup_prefix, key_hash, scopes)
     VALUES ($1, 'test', $2, $3, '{events:write}') RETURNING id::text`,
    [organizationId, randomBytes(4).toString('hex'), randomBytes(32)],
  );
  const apiKeyId = key[0]?.id;
  if (apiKeyId === undefined) throw new Error('api key insert returned no row');
  return { organizationId, apiKeyId };
}
