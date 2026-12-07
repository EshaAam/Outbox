import type { LoggerService } from '@nestjs/common';

export interface ShutdownOptions {
  /** Hard limit for the whole shutdown; after it the process exits with code 1. */
  readonly timeoutMs: number;
  /** Closes the app: Nest runs its shutdown hooks and closes the HTTP server. */
  readonly close: () => Promise<void>;
  readonly exit: (code: number) => void;
  readonly logger: Pick<LoggerService, 'log' | 'error'>;
}

/**
 * Returns a signal handler that shuts the app down exactly once.
 *
 * Why not Nest's enableShutdownHooks(): after closing the app it re-sends the
 * signal to the process, so a clean shutdown exits with 143 (128 + SIGTERM)
 * instead of 0, and it has no deadline. Here a clean close exits 0, a failed or
 * overdue close exits 1, and a second signal never interrupts a shutdown
 * that's already running.
 */
export function createShutdownHandler(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { timeoutMs, close, exit, logger } = options;
  let started = false;

  return async (signal) => {
    if (started) {
      logger.log({ signal }, 'shutdown already in progress; signal ignored');
      return;
    }
    started = true;
    logger.log({ signal, timeout_ms: timeoutMs }, 'shutdown started');

    // Deliberately not unref'd: if close() hangs on a stuck socket, this timer
    // is what guarantees the process still exits.
    const deadline = setTimeout(() => {
      logger.error({ signal, timeout_ms: timeoutMs }, 'shutdown timed out; forcing exit');
      exit(1);
    }, timeoutMs);

    try {
      await close();
      clearTimeout(deadline);
      logger.log({ signal }, 'shutdown complete');
      exit(0);
    } catch (error) {
      clearTimeout(deadline);
      logger.error(
        { signal, err: error instanceof Error ? error.message : String(error) },
        'shutdown failed',
      );
      exit(1);
    }
  };
}
