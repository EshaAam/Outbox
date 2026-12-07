import { type DynamicModule, Global, Module } from '@nestjs/common';

import type { AppConfig } from './config.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

/**
 * Provides the already-validated config. Validation happens in main.ts before
 * Nest starts, so a bad environment fails fast with a readable message instead
 * of a DI stack trace.
 */
@Global()
@Module({})
export class ConfigModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ConfigModule,
      providers: [{ provide: APP_CONFIG, useValue: config }],
      exports: [APP_CONFIG],
    };
  }
}
