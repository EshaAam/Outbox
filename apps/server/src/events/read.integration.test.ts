import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { encodeTypeId } from '@outbox/contracts';
import type { PrismaClient } from '@outbox/db';
import { type MigratedPostgres, startMigratedPostgres } from '@outbox/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { issueApiKey } from '../auth/issue-api-key.js';
import type { ApiKeyScope } from '../auth/api-key.js';
import { PRISMA } from '../database/database.module.js';
import { TEST_API_KEY_PEPPER, testConfig } from '../testing/test-config.js';

interface Summary {
  id: string;
  type: string;
  idempotency_key: string | null;
  occurred_at: string | null;
  created_at: string;
}
interface Page {
  data: Summary[];
  next_cursor: string | null;
}

describe('GET /v1/events and /v1/events/{id} against a real PostgreSQL', () => {
  let database: MigratedPostgres | undefined;
  let app: NestFastifyApplication | undefined;
  let sql: pg.Pool | undefined;
  const a = { id: '', apiKeyId: '', rw: '', writeOnly: '' };
  const b = { id: '', rw: '' };
  const c = { id: '', apiKeyId: '', rw: '' };

  beforeAll(async () => {
    database = await startMigratedPostgres();
    app = await createApp(testConfig({ databaseUrl: database.url }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    sql = new pg.Pool({ connectionString: database.url, max: 2 });

    const prisma = app.get<PrismaClient>(PRISMA);
    const org = async (slug: string) =>
      (await prisma.organization.create({ data: { name: slug, slug } })).id;
    const key = (organizationId: string, scopes: [ApiKeyScope, ...ApiKeyScope[]]) =>
      issueApiKey(prisma, TEST_API_KEY_PEPPER, { organizationId, name: 'k', scopes });

    a.id = await org('org-a');
    const aKey = await key(a.id, ['events:write', 'events:read']);
    a.rw = aKey.key;
    a.apiKeyId = aKey.id;
    a.writeOnly = (await key(a.id, ['events:write'])).key;
    b.id = await org('org-b');
    b.rw = (await key(b.id, ['events:write', 'events:read'])).key;
    c.id = await org('org-c');
    const cKey = await key(c.id, ['events:read']);
    c.rw = cKey.key;
    c.apiKeyId = cKey.id;
  }, 180_000);

  afterAll(async () => {
    await sql?.end();
    await app?.close();
    await database?.stop();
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

  it('lists events newest first, as summaries without data', async () => {
    await post({ type: 'order.created', data: { n: 1 } }, a.rw);
    await post(
      { type: 'order.paid', data: { n: 2 }, occurred_at: '2026-12-06T10:15:30Z' },
      a.rw,
      'paid-1',
    );

    const response = await get('/v1/events?limit=2', a.rw);

    expect(response.statusCode).toBe(200);
    const page = response.json<Page>();
    expect(page.data.map((event) => event.type)).toEqual(['order.paid', 'order.created']);
    expect(page.data[0]).toEqual({
      id: page.data[0]?.id,
      type: 'order.paid',
      idempotency_key: 'paid-1',
      occurred_at: '2026-12-06T10:15:30.000Z',
      created_at: page.data[0]?.created_at,
    });
    expect(page.data[0]).not.toHaveProperty('data');
  });

  it('returns the detail with data; the ID from POST round-trips', async () => {
    const created = await post({ type: 'user.registered', data: { email_verified: true } }, a.rw);
    const id = created.json<{ id: string }>().id;

    const response = await get(`/v1/events/${id}`, a.rw);

    expect(response.statusCode).toBe(200);
    expect(response.json<Summary & { data: unknown }>()).toMatchObject({
      id,
      type: 'user.registered',
      idempotency_key: null,
      occurred_at: null,
      data: { email_verified: true },
    });
  });

  it('pages through events sharing one timestamp, each exactly once', async () => {
    // Inserted in one statement, so all 7 share created_at exactly.
    const { rows } = await db().query<{ id: string }>(
      `INSERT INTO events (organization_id, api_key_id, event_type, payload, payload_bytes)
       SELECT $1, $2, 'batch.item', '{"n":1}', 7 FROM generate_series(1, 7)
       RETURNING id::text`,
      [c.id, c.apiKeyId],
    );
    const expected = rows.map((row) => encodeTypeId('evt', row.id));

    const seen: string[] = [];
    const cursors: (string | null)[] = [];
    let url = '/v1/events?limit=3';
    for (;;) {
      const page = (await get(url, c.rw)).json<Page>();
      seen.push(...page.data.map((event) => event.id));
      cursors.push(page.next_cursor);
      if (page.next_cursor === null) break;
      url = `/v1/events?limit=3&cursor=${page.next_cursor}`;
    }

    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(new Set(expected));
    expect(cursors.map((cursor) => cursor === null)).toEqual([false, false, true]);
  });

  it('ends with next_cursor null when the last page is exactly full', async () => {
    const page = (await get('/v1/events?limit=7', c.rw)).json<Page>();
    expect(page.data).toHaveLength(7);
    expect(page.next_cursor).toBeNull();
  });

  it('filters by type and time window', async () => {
    const page = (
      await get('/v1/events?type=order.paid&created_after=2000-01-01T00:00:00Z', a.rw)
    ).json<Page>();
    expect(page.data.map((event) => event.type)).toEqual(['order.paid']);

    const future = (await get('/v1/events?created_after=2999-01-01T00:00:00Z', a.rw)).json<Page>();
    expect(future.data).toEqual([]);
  });

  it.each([
    ['garbage', 'not-a-cursor!!'],
    ['a wrong shape', Buffer.from('{"t":"1","i":"x"}').toString('base64url')],
  ])('rejects %s cursor with 400 invalid_cursor', async (_label, cursor) => {
    const response = await get(`/v1/events?cursor=${encodeURIComponent(cursor)}`, a.rw);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ code: string }>().code).toBe('invalid_cursor');
  });

  it.each([
    ['limit=0', 'limit'],
    ['limit=101', 'limit'],
    ['page=2', 'page'],
    ['type=Bad%20Type', 'type'],
  ])('rejects query %s with 400 validation_failed', async (query, path) => {
    const response = await get(`/v1/events?${query}`, a.rw);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe(path);
  });

  describe('tenant isolation', () => {
    it("never lists another organization's events", async () => {
      await post({ type: 'secret.thing', data: { owner: 'b' } }, b.rw);

      const asA = (await get('/v1/events?limit=100', a.rw)).json<Page>();
      expect(asA.data.map((event) => event.type)).not.toContain('secret.thing');
      const asB = (await get('/v1/events?limit=100', b.rw)).json<Page>();
      expect(asB.data.map((event) => event.type)).toEqual(['secret.thing']);
    });

    it("answers 404 for another organization's event, exactly like a missing one", async () => {
      const ofB = (await post({ type: 'b.only', data: {} }, b.rw)).json<{ id: string }>().id;

      const crossTenant = await get(`/v1/events/${ofB}`, a.rw);
      const missing = await get(
        `/v1/events/${encodeTypeId('evt', '01890a5d-ac96-774b-bcce-b302099a8057')}`,
        a.rw,
      );

      expect(crossTenant.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      // Everything but request_id, which differs per request by design.
      const strip = (body: string) =>
        Object.fromEntries(
          Object.entries(JSON.parse(body) as Record<string, unknown>).filter(
            ([key]) => key !== 'request_id',
          ),
        );
      expect(strip(crossTenant.body)).toEqual(strip(missing.body));
    });

    it.each([
      ['malformed', 'evt_not-an-id'],
      ['another prefix', encodeTypeId('ep', '01890a5d-ac96-774b-bcce-b302099a8057')],
      ['a raw UUID', '01890a5d-ac96-774b-bcce-b302099a8057'],
    ])('answers 404 for a %s ID', async (_label, id) => {
      expect((await get(`/v1/events/${id}`, a.rw)).statusCode).toBe(404);
    });
  });

  it('requires the events:read scope', async () => {
    expect((await get('/v1/events', a.writeOnly)).statusCode).toBe(403);
    expect((await get(`/v1/events/evt_x`, a.writeOnly)).statusCode).toBe(403);
  });
});
