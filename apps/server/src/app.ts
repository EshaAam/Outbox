import { type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module.js';
import type { AppConfig } from './config/config.js';
import { assignRequestId } from './http/request-id.js';

/**
 * Largest accepted request body (design §12.6). Fastify enforces it while
 * reading, before parsing, so an oversized body never gets buffered in full.
 */
export const BODY_LIMIT_BYTES = 256 * 1024;

export interface CreateAppOptions {
  /** Extra modules to mount; tests use it for fixture controllers. */
  readonly imports?: readonly Type[];
}

/** Builds the app without listening, so tests and main.ts share one setup. */
export async function createApp(
  config: AppConfig,
  options: CreateAppOptions = {},
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    bodyLimit: BODY_LIMIT_BYTES,
    genReqId: assignRequestId,
    // genReqId validates any inbound x-request-id itself.
    requestIdHeader: false,
  });
  // Echo the ID on every response, including 404s and body-parsing errors.
  adapter.getInstance().addHook('onRequest', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(config, options.imports ?? []),
    adapter,
    // abortOnError: false makes a broken module graph throw (testable) instead
    // of calling process.exit inside Nest.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types its options as a class, but its documented API takes a plain object.
    { bufferLogs: true, abortOnError: false },
  );
  app.useLogger(app.get(Logger));
  return app;
}
