import { Logger } from '@nestjs/common';

import { createApp } from './app.js';
import { loadConfig } from './config/config.js';
import { createShutdownHandler } from './shutdown.js';

async function main(): Promise<void> {
  // Validate before Nest starts, so a bad environment produces a short, readable
  // list of problems (variable names only, never values) and exit code 1.
  const result = loadConfig(process.env);
  if (!result.ok) {
    const lines = result.errors.map((error) => `  - ${error}`).join('\n');
    process.stderr.write(`Outbox: invalid configuration\n${lines}\n`);
    process.exitCode = 1;
    return;
  }
  const { config } = result;

  const app = await createApp(config);
  // A context-named Nest Logger: nestjs-pino treats a trailing string argument
  // as the context, so this gives structured fields plus a readable message.
  const logger = new Logger('Main');

  const shutdown = createShutdownHandler({
    timeoutMs: config.shutdownTimeoutMs,
    close: () => app.close(),
    exit: (code) => process.exit(code),
    logger,
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(signal));
  }

  await app.listen(config.port, config.host);
  logger.log(
    { roles: config.roles, host: config.host, port: config.port, node_env: config.nodeEnv },
    `Outbox server listening (roles: ${config.roles.join(', ')})`,
  );
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`Outbox: failed to start\n${detail}\n`);
  process.exit(1);
});
