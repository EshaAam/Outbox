import { type DynamicModule, Module } from '@nestjs/common';

import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { modulesForRoles } from './roles/role-modules.js';

@Module({})
export class AppModule {
  /** Shared infrastructure is always mounted; role modules only when enabled. */
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule.forRoot(config),
        DatabaseModule,
        HealthModule,
        ...modulesForRoles(config.roles),
      ],
    };
  }
}
