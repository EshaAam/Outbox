import type { AddressInfo } from 'node:net';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';
import { type AppConfig, ROLES, type Role } from './config/config.js';
import { PG_POOL } from './database/database.module.js';
import {
  ApiModule,
  DispatcherModule,
  modulesForRoles,
  ROLE_MARKERS,
  WorkerModule,
} from './roles/role-modules.js';
import { createShutdownHandler } from './shutdown.js';
import { allRoleCombinations } from './testing/role-combinations.js';

// Nothing listens on port 1, so connections are refused immediately. These tests
// don't need a database; /readyz against a real one is covered in M0.5.
const UNREACHABLE_DB = 'postgres://outbox:outbox@127.0.0.1:1/outbox';

function testConfig(roles: readonly Role[]): AppConfig {
  return {
    nodeEnv: 'test',
    roles,
    host: '127.0.0.1',
    port: 0,
    databaseUrl: UNREACHABLE_DB,
    logLevel: 'silent',
    shutdownTimeoutMs: 5000,
    allowPrivateTargets: false,
    allowInsecureHttp: false,
    failpoints: undefined,
  };
}

let app: NestFastifyApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function boot(roles: readonly Role[]): Promise<NestFastifyApplication> {
  app = await createApp(testConfig(roles));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('modulesForRoles', () => {
  it.each(allRoleCombinations().map((combo) => [combo.join(','), combo]))(
    'maps %s to exactly its modules',
    (_label, combo) => {
      const expected = combo.map(
        (role) => ({ api: ApiModule, dispatcher: DispatcherModule, worker: WorkerModule })[role],
      );
      expect(modulesForRoles(combo)).toEqual(expected);
    },
  );
});

describe('booted app', () => {
  it.each(allRoleCombinations().map((combo) => [combo.join(','), combo]))(
    'roles %s: mounts exactly those role modules, plus health',
    async (_label, combo) => {
      const booted = await boot(combo);

      for (const role of ROLES) {
        const marker = ROLE_MARKERS[role];
        if (combo.includes(role)) {
          expect(booted.get(marker, { strict: false })).toBeInstanceOf(marker);
        } else {
          expect(() => booted.get(marker, { strict: false })).toThrow();
        }
      }

      const health = await booted.inject({ method: 'GET', url: '/healthz' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: 'ok' });
    },
  );

  it('/readyz returns 503 when Postgres is unreachable', async () => {
    const booted = await boot(['api']);

    const response = await booted.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable', checks: { postgres: 'down' } });
  });
});

describe('graceful shutdown of the real app', () => {
  it('runs shutdown hooks, closes the HTTP server and the pool, then exits 0', async () => {
    const booted = await boot(['api', 'dispatcher', 'worker']);
    await booted.listen(0, '127.0.0.1');
    const { port } = booted.getHttpServer().address() as AddressInfo;
    const url = `http://127.0.0.1:${String(port)}/healthz`;
    expect((await fetch(url)).status).toBe(200);

    const pool = booted.get<pg.Pool>(PG_POOL);
    const roleStopping = vi.spyOn(ROLE_MARKERS.worker.prototype, 'beforeApplicationShutdown');
    const exit = vi.fn<(code: number) => void>();
    const shutdown = createShutdownHandler({
      timeoutMs: 5000,
      close: () => booted.close(),
      exit,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    await shutdown('SIGTERM');
    app = undefined; // already closed

    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(roleStopping).toHaveBeenCalledOnce();
    expect(pool.ended).toBe(true);
    // The listener is gone: a new connection is refused, not queued.
    await expect(fetch(url)).rejects.toThrow();
  });
});
