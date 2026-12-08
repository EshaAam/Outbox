import { parseArgs } from 'node:util';

import { createPrismaClient } from '@outbox/db';
import pg from 'pg';

import { type ApiKeyScope, isApiKeyScope } from '../auth/api-key.js';
import { issueApiKey } from '../auth/issue-api-key.js';
import { loadConfig } from '../config/config.js';

/**
 * Usage: pnpm api-key:create --org <slug> --name <name> --scopes events:write,events:read
 *
 * The only way to create API keys until dashboard admins can (M5). A key must
 * never be able to mint keys, so there is deliberately no API for this yet.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      org: { type: 'string' },
      name: { type: 'string' },
      scopes: { type: 'string' },
    },
  });
  const scopes = (values.scopes ?? '').split(',').map((scope) => scope.trim());
  const invalid = scopes.filter((scope) => !isApiKeyScope(scope));
  if (values.org === undefined || values.name === undefined || invalid.length > 0) {
    fail(
      'Usage: pnpm api-key:create --org <slug> --name <name> --scopes <scope,...>\n' +
        (invalid.length > 0 ? `Unknown scope(s): ${invalid.join(', ')}\n` : ''),
    );
    return 1;
  }
  const [first, ...rest] = scopes as ApiKeyScope[];
  if (first === undefined) return 1;

  const result = loadConfig(process.env);
  if (!result.ok) {
    fail(`Invalid configuration:\n${result.errors.map((error) => `  - ${error}`).join('\n')}\n`);
    return 1;
  }

  const pool = new pg.Pool({ connectionString: result.config.databaseUrl, max: 1 });
  const prisma = createPrismaClient(pool);
  try {
    const organization = await prisma.organization.findUnique({
      where: { slug: values.org },
      select: { id: true },
    });
    if (organization === null) {
      fail(`No organization with slug "${values.org}". Run pnpm db:seed for the demo one.\n`);
      return 1;
    }
    const issued = await issueApiKey(prisma, result.config.apiKeyPepper, {
      organizationId: organization.id,
      name: values.name,
      scopes: [first, ...rest],
    });
    // stdout only, never a log: this is the one time the plaintext exists.
    process.stdout.write(
      `API key "${values.name}" created for organization "${values.org}" (id ${issued.id}).\n` +
        `Scopes: ${[first, ...rest].join(', ')}\n` +
        `Store this key now; it can't be shown again:\n\n${issued.key}\n`,
    );
    return 0;
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

function fail(message: string): void {
  process.stderr.write(message);
}

process.exitCode = await main();
