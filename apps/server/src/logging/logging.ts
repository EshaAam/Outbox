import type { Options } from 'pino-http';

import type { AppConfig } from '../config/config.js';

/**
 * Header values that must never reach a log line. Logs carry IDs, not content,
 * and credentials are the worst content to leak (design §12.7).
 */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers["proxy-authorization"]',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["webhook-signature"]',
  'res.headers["set-cookie"]',
];

/**
 * Orchestrators poll these every few seconds; logging each probe would drown
 * real traffic. Excluded at the route level (see LoggingModule) because under
 * Fastify the middleware sees a rewritten req.url, so a URL check here can't
 * match reliably.
 */
export const UNLOGGED_PATHS = ['healthz', 'readyz'] as const;

export function createHttpLoggerOptions(config: Pick<AppConfig, 'logLevel'>): Options {
  return {
    level: config.logLevel,
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
  };
}
