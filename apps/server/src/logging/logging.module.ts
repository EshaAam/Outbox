import { type DynamicModule, Module, RequestMethod } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';

import type { AppConfig } from '../config/config.js';
import { createHttpLoggerOptions, UNLOGGED_PATHS } from './logging.js';

@Module({})
export class LoggingModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: createHttpLoggerOptions(config),
          exclude: UNLOGGED_PATHS.map((path) => ({ method: RequestMethod.GET, path })),
        }),
      ],
    };
  }
}
