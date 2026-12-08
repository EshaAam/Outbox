import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createApp } from '../app.js';
import { testConfig } from '../testing/test-config.js';

// The shared, migrated Postgres from the global setup: never the dev database.
const CONTAINER_START_TIMEOUT_MS = 180_000;

describe('/readyz against a real PostgreSQL', () => {
  let app: NestFastifyApplication | undefined;

  beforeAll(async () => {
    app = await createApp(testConfig({ databaseUrl: inject('databaseUrl') }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, CONTAINER_START_TIMEOUT_MS);

  // Guarded, so a failed setup (e.g. Docker not running) reports that one
  // error instead of a second, misleading one from teardown.
  afterAll(async () => {
    await app?.close();
  });

  function booted(): { app: NestFastifyApplication; url: string } {
    if (!app) throw new Error('setup did not complete');
    return { app, url: inject('databaseUrl') };
  }

  it('returns 200 when Postgres answers', async () => {
    const response = await booted().app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(200);
    // No Redis in this test: it is reported down, and readiness doesn't depend on it.
    expect(response.json()).toEqual({ status: 'ready', checks: { postgres: 'up', redis: 'down' } });
  });

  it("answered through the server's own pool", async () => {
    const { app: server, url } = booted();
    await server.inject({ method: 'GET', url: '/readyz' });

    // The pool names its connections after the active roles, so Postgres can
    // attribute them; an idle connection stays open after the check.
    const observer = new pg.Client({ connectionString: url });
    await observer.connect();
    try {
      const { rows } = await observer.query<{ connections: string }>(
        "SELECT count(*) AS connections FROM pg_stat_activity WHERE application_name = 'outbox-api'",
      );
      expect(Number(rows[0]?.connections)).toBeGreaterThan(0);
    } finally {
      await observer.end();
    }
  });
});
