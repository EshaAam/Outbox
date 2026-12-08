import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { ApiKeyGuard } from './api-key.guard.js';
import { ApiKeyAuthService } from './api-key-auth.service.js';
import { ApiKeysRepository } from './api-keys.repository.js';

@Module({
  providers: [ApiKeysRepository, ApiKeyAuthService, { provide: APP_GUARD, useClass: ApiKeyGuard }],
})
export class AuthModule {}
