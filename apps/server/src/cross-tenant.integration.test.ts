import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PrismaClient } from '@outbox/db';
import type { RouteOptions } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createApp } from './app.js';
import { issueApiKey } from './auth/issue-api-key.js';
import { PRISMA } from './database/database.module.js';
import { TEST_API_KEY_PEPPER, testConfig, uniqueSlug } from './testing/test-config.js';

/**
 * Tenant isolation across every route (design §12.2, layer 5): organization B,
 * holding a fully scoped key of its own, aims each route at organization A's
 * data. Every read must come back 404 or empty, and every write must land in B.
 *
 * The first test compares the routes the app actually registers with this
 * matrix, so a new route fails CI until it gets a cross-tenant case here.
 */

/** Routes with no tenant data; they answer the same for everyone. */
const PUBLIC_ROUTES = new Set(['GET /healthz', 'GET /readyz']);

/** Every tenant route, keyed as Fastify registers it. Each has a test below. */
const MATRIX = new Set(['POST /v1/events', 'GET /v1/events', 'GET /v1/events/:id']);

interface Summary {
  id: string;
  type: string;
}
interface Page {
  data: Summary[];
  next_cursor: string | null;
}

describe('cross-tenant isolation over every route, against a real PostgreSQL', () => {
  let app: NestFastifyApplication | undefined;
  let sql: pg.Pool | undefined;
  const registered: string[] = [];

  // A unique type and payload marker, so any leak of A's data into a response
  // to B is detectable by searching the raw body.
  const marker = `secret-${crypto.randomUUID()}`;
  const aType = `tenant_a_${crypto.randomUUID().slice(0, 8)}.created`;
  const a = { id: '', key: '', eventIds: [] as string[], cursor: '' };
  const b = { id: '', key: '' };

  beforeAll(async () => {
    app = await createApp(testConfig({ databaseUrl: inject('databaseUrl') }));
    // Routes are registered during init, so the hook has to go in first.
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRoute', (route: RouteOptions) => {
        const methods = Array.isArray(route.method) ? route.method : [route.method];
        // Fastify adds a HEAD twin for every GET; it runs the same handler.
        for (const method of methods)
          if (method !== 'HEAD') registered.push(`${method} ${route.url}`);
      });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    sql = new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 });

    const prisma = app.get<PrismaClient>(PRISMA);
    const orgWithKey = async (prefix: string) => {
      const slug = uniqueSlug(prefix);
      const org = await prisma.organization.create({ data: { name: slug, slug } });
      const { key } = await issueApiKey(prisma, TEST_API_KEY_PEPPER, {
        organizationId: org.id,
        name: 'full',
        scopes: ['events:write', 'events:read'],
      });
      return { id: org.id, key };
    };
    Object.assign(a, await orgWithKey('tenant-a'));
    Object.assign(b, await orgWithKey('tenant-b'));

    for (let n = 0; n < 3; n += 1) {
      const response = await post(
        { type: aType, data: { marker, n } },
        a.key,
        `a-key-${String(n)}`,
      );
      expect(response.statusCode).toBe(202);
      a.eventIds.push(response.json<Summary>().id);
    }
    await post({ type: 'tenant_b.created', data: { n: 0 } }, b.key);
    await post({ type: 'tenant_b.created', data: { n: 1 } }, b.key);

    const firstPage = await get('/v1/events?limit=1', a.key);
    const cursor = firstPage.json<Page>().next_cursor;
    if (cursor === null) throw new Error('organization A should have a second page');
    a.cursor = cursor;
  });

  afterAll(async () => {
    await sql?.end();
    await app?.close();
  });

  function db(): pg.Pool {
    if (!sql) throw new Error('setup did not complete');
    return sql;
  }

  function server(): NestFastifyApplication {
    if (!app) throw new Error('setup did not complete');
    return app;
  }

  function get(url: string, apiKey: string) {
    return server().inject({ method: 'GET', url, headers: { authorization: `Bearer ${apiKey}` } });
  }

  function post(body: unknown, apiKey: string, idempotencyKey?: string) {
    return server().inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
      },
      payload: JSON.stringify(body),
    });
  }

  async function countEvents(organizationId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE organization_id = $1',
      [organizationId],
    );
    return rows[0]?.n ?? -1;
  }

  it('covers every registered route: each is public or has a case in the matrix', () => {
    const tenantRoutes = registered.filter((route) => !PUBLIC_ROUTES.has(route));
    expect(new Set(tenantRoutes)).toEqual(MATRIX);
  });

  describe('GET /v1/events/:id', () => {
    it("returns the same 404 for A's event as for an ID that never existed", async () => {
      // Same shape and detail as a miss; only the request ID differs.
      const withoutRequestId = (body: string) => {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        delete parsed['request_id'];
        return parsed;
      };
      const missing = await get('/v1/events/evt_01h455vb4pex5vsknk084sn02q', b.key);

      for (const id of a.eventIds) {
        const response = await get(`/v1/events/${id}`, b.key);

        expect(response.statusCode).toBe(404);
        expect(response.json<{ code: string }>().code).toBe('not_found');
        expect(response.body).not.toContain(marker);
        expect(withoutRequestId(response.body)).toEqual(withoutRequestId(missing.body));
      }
    });

    it("still serves A's event to A, so the 404 above is about the tenant", async () => {
      const response = await get(`/v1/events/${a.eventIds[0] ?? ''}`, a.key);
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(marker);
    });
  });

  describe('GET /v1/events', () => {
    it("never lists A's events to B", async () => {
      const response = await get('/v1/events?limit=100', b.key);

      expect(response.statusCode).toBe(200);
      const page = response.json<Page>();
      expect(page.data.map((event) => event.type)).toEqual([
        'tenant_b.created',
        'tenant_b.created',
      ]);
      expect(response.body).not.toContain(aType);
    });

    it("returns nothing when B filters by A's event type", async () => {
      const response = await get(`/v1/events?type=${aType}`, b.key);

      expect(response.statusCode).toBe(200);
      expect(response.json<Page>()).toEqual({ data: [], next_cursor: null });
    });

    it("gives B only B's events when B replays a cursor taken from A's list", async () => {
      // The cursor is an unsigned position (time, id), not a capability: the
      // organization filter comes from the key, so A's cursor can only move B
      // through B's own events.
      const response = await get(`/v1/events?cursor=${a.cursor}`, b.key);

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(aType);
      for (const event of response.json<Page>().data) expect(event.type).toBe('tenant_b.created');
    });
  });

  describe('POST /v1/events', () => {
    it("creates B's own event when B reuses A's Idempotency-Key and body", async () => {
      const before = await countEvents(a.id);

      const response = await post({ type: aType, data: { marker, n: 0 } }, b.key, 'a-key-0');

      // A fresh 202, not a 200 replay of A's event.
      expect(response.statusCode).toBe(202);
      expect(response.headers['idempotent-replayed']).toBeUndefined();
      const id = response.json<Summary>().id;
      expect(a.eventIds).not.toContain(id);
      expect(await countEvents(a.id)).toBe(before);
      // The Location it returns works for B and is a 404 for A.
      const location = response.headers.location;
      expect(location).toBe(`/v1/events/${id}`);
      expect((await get(`/v1/events/${id}`, b.key)).statusCode).toBe(200);
      expect((await get(`/v1/events/${id}`, a.key)).statusCode).toBe(404);
    });

    it('rejects an organization_id in the body instead of honouring it', async () => {
      const beforeA = await countEvents(a.id);
      const beforeB = await countEvents(b.id);

      const response = await post(
        { type: 'tenant_b.created', data: {}, organization_id: a.id },
        b.key,
      );

      expect(response.statusCode).toBe(400);
      expect(response.json<{ code: string }>().code).toBe('validation_failed');
      expect(await countEvents(a.id)).toBe(beforeA);
      expect(await countEvents(b.id)).toBe(beforeB);
    });
  });
});
