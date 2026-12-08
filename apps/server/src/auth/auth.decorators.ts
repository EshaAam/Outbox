import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import type { ApiKeyScope } from './api-key.js';
import type { AuthContext } from './api-key-auth.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by ApiKeyGuard on authenticated routes. */
    auth?: AuthContext;
  }
}

export const REQUIRED_SCOPES = Symbol('REQUIRED_SCOPES');
export const PUBLIC_ROUTE = Symbol('PUBLIC_ROUTE');

/** The route requires a valid API key holding every listed scope. */
export const RequireScopes = (...scopes: [ApiKeyScope, ...ApiKeyScope[]]) =>
  SetMetadata(REQUIRED_SCOPES, scopes);

/** The route needs no credential (health checks only). */
export const Public = () => SetMetadata(PUBLIC_ROUTE, true);

/** The caller's AuthContext, from the credential (never from the URL or body). */
export const Auth = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const auth = context.switchToHttp().getRequest<FastifyRequest>().auth;
  // A programming error, not a client error: @Auth() on a route without
  // @RequireScopes. Surfaces as a 500 and in the logs.
  if (auth === undefined) throw new Error('@Auth() used on a route without @RequireScopes()');
  return auth;
});
