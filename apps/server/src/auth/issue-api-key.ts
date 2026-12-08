import { Prisma, type PrismaClient } from '@outbox/db';

import { type ApiKeyScope, generateApiKey, hashApiKey } from './api-key.js';

export interface IssueApiKeyInput {
  readonly organizationId: string;
  readonly name: string;
  readonly scopes: readonly [ApiKeyScope, ...ApiKeyScope[]];
  readonly expiresAt?: Date;
}

export interface IssuedApiKey {
  readonly id: string;
  /** The only time the plaintext exists. Show it once; it can't be recovered. */
  readonly key: string;
}

/**
 * Creates a key and stores only its peppered hash. The lookup prefix is 8
 * base62 characters (~47 bits), so a collision with the unique index is
 * vanishingly rare, but it's retried rather than surfaced as an error.
 */
export async function issueApiKey(
  prisma: PrismaClient,
  pepper: string,
  input: IssueApiKeyInput,
): Promise<IssuedApiKey> {
  for (let attempt = 1; ; attempt++) {
    const { key, lookupPrefix } = generateApiKey();
    try {
      const created = await prisma.apiKey.create({
        data: {
          organizationId: input.organizationId,
          name: input.name,
          lookupPrefix,
          // A copy into a plain ArrayBuffer-backed array, the type Prisma accepts for Bytes.
          keyHash: new Uint8Array(hashApiKey(key, pepper)),
          scopes: [...input.scopes],
          expiresAt: input.expiresAt ?? null,
        },
        select: { id: true },
      });
      return { id: created.id, key };
    } catch (error) {
      const prefixTaken =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
      if (!prefixTaken || attempt === 3) throw error;
    }
  }
}
