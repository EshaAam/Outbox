import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { ApiError } from '../http/errors.js';
import type { ApiKeyScope } from './api-key.js';
import { ApiKeyAuthService } from './api-key-auth.service.js';
import { PUBLIC_ROUTE, REQUIRED_SCOPES } from './auth.decorators.js';

/**
 * Registered globally, so authentication is deny-by-default: every route must
 * declare @RequireScopes(...) or @Public(). A route with neither fails closed
 * with a 500, so forgetting the decorator can never publish an open endpoint.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ApiKeyAuthService) private readonly auth: ApiKeyAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_ROUTE, targets) === true) {
      return true;
    }
    const required = this.reflector.getAllAndOverride<ApiKeyScope[] | undefined>(
      REQUIRED_SCOPES,
      targets,
    );
    if (required === undefined) {
      throw new Error(
        `Route ${context.getClass().name}.${context.getHandler().name} declares no auth policy`,
      );
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const auth = await this.auth.authenticate(request.headers.authorization);
    const missing = required.filter((scope) => !auth.scopes.includes(scope));
    if (missing.length > 0) {
      throw new ApiError(
        'insufficient_scope',
        `This API key needs the scope: ${missing.join(', ')}`,
      );
    }
    request.auth = auth;
    return true;
  }
}
