import { type ArgumentsHost, Catch, type ExceptionFilter, Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ERROR_CATALOGUE, toApiError, toProblem } from './errors.js';

/** Turns every error that reaches Nest into RFC 9457 problem+json. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    const error = toApiError(exception);
    if (ERROR_CATALOGUE[error.code].status >= 500) {
      this.logger.error(
        { request_id: request.id, err: describeForLog(exception) },
        'unhandled error',
      );
    }

    void reply
      .status(ERROR_CATALOGUE[error.code].status)
      .headers(error.headers ?? {})
      .type('application/problem+json')
      .send(toProblem(error, request.id));
  }
}

/**
 * What we log about an unexpected error. Deliberately not the whole object:
 * driver errors carry extra fields (e.g. pg's `detail`, `where`) that can
 * include row values, i.e. tenant data that must never reach the logs.
 */
function describeForLog(exception: unknown): Record<string, unknown> {
  if (!(exception instanceof Error)) return { type: typeof exception };
  const code = (exception as Error & { code?: unknown }).code;
  return {
    name: exception.name,
    message: exception.message,
    ...(typeof code === 'string' ? { code } : {}),
    stack: exception.stack,
  };
}
