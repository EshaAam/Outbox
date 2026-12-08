import { timingSafeEqual } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { CLOCK, type Clock } from '../clock.js';
import type { AppConfig } from '../config/config.js';
import { APP_CONFIG } from '../config/config.module.js';
import { ApiError } from '../http/errors.js';
import {
  type ApiKeyScope,
  hashApiKey,
  isApiKeyScope,
  parseApiKey,
  parseBearer,
} from './api-key.js';
import { ApiKeysRepository } from './api-keys.repository.js';
import { LastUsedThrottle } from './last-used-throttle.js';

/** Who is calling. Always derived from the credential, never from the request (invariant 7). */
export interface AuthContext {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly scopes: readonly ApiKeyScope[];
}

// Compared against when the prefix is unknown, so an unknown key costs the
// same HMAC + comparison as a known one and timing doesn't reveal which
// prefixes exist.
const NO_MATCH_HASH = Buffer.alloc(32);

const MISSING = 'Send an API key as "Authorization: Bearer obx_sk_…".';
const INVALID = 'The API key is invalid, revoked or expired.';

@Injectable()
export class ApiKeyAuthService {
  private readonly throttle: LastUsedThrottle;

  constructor(
    @Inject(ApiKeysRepository) private readonly repository: ApiKeysRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) clock: Clock,
  ) {
    this.throttle = new LastUsedThrottle(clock);
  }

  async authenticate(authorizationHeader: string | undefined): Promise<AuthContext> {
    const token = parseBearer(authorizationHeader);
    if (token === undefined) throw unauthorized(MISSING);

    const lookupPrefix = parseApiKey(token);
    const stored =
      lookupPrefix === undefined
        ? undefined
        : await this.repository.findForAuthentication(lookupPrefix);

    // One code path for every failure (unknown, wrong secret, revoked,
    // expired), so callers can't tell which check failed.
    const matches = timingSafeEqual(
      hashApiKey(token, this.config.apiKeyPepper),
      stored?.keyHash ?? NO_MATCH_HASH,
    );
    if (stored === undefined || !matches || !stored.active) throw unauthorized(INVALID);

    if (this.throttle.shouldTouch(stored.id)) await this.repository.touchLastUsed(stored.id);

    return {
      organizationId: stored.organizationId,
      apiKeyId: stored.id,
      scopes: stored.scopes.filter(isApiKeyScope),
    };
  }
}

function unauthorized(detail: string): ApiError {
  return new ApiError('invalid_credentials', detail, undefined, { 'www-authenticate': 'Bearer' });
}
