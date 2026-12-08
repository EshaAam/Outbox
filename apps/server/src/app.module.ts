import { type DynamicModule, Module, type Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';

import { AuthModule } from './auth/auth.module.js';
import { ClockModule } from './clock.js';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { ProblemFilter } from './http/problem.filter.js';
import { LoggingModule } from './logging/logging.module.js';
import { RedisModule } from './redis/redis.module.js';
import { modulesForRoles } from './roles/role-modules.js';

@Module({})
export class AppModule {
  /** Shared infrastructure is always mounted; role modules only when enabled. */
  static register(config: AppConfig, extraImports: readonly Type[] = []): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        ClockModule,
        LoggingModule.forRoot(config),
        DatabaseModule,
        RedisModule,
        // In every role: its guard is global and deny-by-default.
        AuthModule,
        HealthModule,
        ...modulesForRoles(config.roles),
        ...extraImports,
      ],
      providers: [{ provide: APP_FILTER, useClass: ProblemFilter }],
    };
  }
}
