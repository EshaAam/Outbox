import { Inject, Injectable } from '@nestjs/common';
import type { PrismaClient } from '@outbox/db';

import { PRISMA } from '../database/database.module.js';

export interface StoredApiKey {
  readonly id: string;
  readonly organizationId: string;
  readonly keyHash: Buffer;
  readonly scopes: readonly string[];
  /** Not revoked and not expired, judged by Postgres now() (invariant 6). */
  readonly active: boolean;
}

@Injectable()
export class ApiKeysRepository {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /**
   * The one query on a tenant table that is not scoped by organization: it is
   * how the organization is discovered. It reads by the unique lookup prefix
   * only, and the caller must verify the hash before trusting the row.
   */
  async findForAuthentication(lookupPrefix: string): Promise<StoredApiKey | undefined> {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        organization_id: string;
        key_hash: Uint8Array;
        scopes: string[];
        active: boolean;
      }[]
    >`
      SELECT id::text, organization_id::text, key_hash, scopes,
             (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS active
      FROM api_keys
      WHERE lookup_prefix = ${lookupPrefix}`;
    const row = rows[0];
    return row === undefined
      ? undefined
      : {
          id: row.id,
          organizationId: row.organization_id,
          keyHash: Buffer.from(row.key_hash),
          scopes: row.scopes,
          active: row.active,
        };
  }

  /**
   * Conditional, so concurrent processes write at most about once a minute per
   * key, by the database clock. Callers also throttle in-process so most
   * requests skip the statement entirely.
   */
  async touchLastUsed(apiKeyId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE api_keys SET last_used_at = now()
      WHERE id = ${apiKeyId}::uuid
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`;
  }
}
