import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { uuidFromTypeId } from '@outbox/contracts';
import type { PrismaClient } from '@outbox/db';
import { type MigratedPostgres, startMigratedPostgres } from '@outbox/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { issueApiKey } from '../auth/issue-api-key.js';
import { PRISMA } from '../database/database.module.js';
import { TEST_API_KEY_PEPPER, testConfig } from '../testing/test-config.js';

interface Accepted {
  id: string;
  type: string;
  created_at: string;
  status: string;
}
interface Problem {
  status: number;
  code: string;
  errors?: { path: string; message: string }[];
}

describe('POST /v1/events against a real PostgreSQL', () => {
  let database: MigratedPostgres | undefined;
  let app: NestFastifyApplication | undefined;
  let sql: pg.Pool | undefined;
  const org = { id: '', writeKey: '', writeKeyId: '', readKey: '' };

  beforeAll(async () => {
    database = await startMigratedPostgres();
    app = await createApp(testConfig({ databaseUrl: database.url, roles: ['api'] }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    sql = new pg.Pool({ connectionString: database.url, max: 2 });

    const prisma = app.get<PrismaClient>(PRISMA);
    org.id = (await prisma.organization.create({ data: { name: 'A', slug: 'org-a' } })).id;
    const write = await issueApiKey(prisma, TEST_API_KEY_PEPPER, {
      organizationId: org.id,
      name: 'writer',
      scopes: ['events:write'],
    });
    org.writeKey = write.key;
    org.writeKeyId = write.id;
    org.readKey = (
      await issueApiKey(prisma, TEST_API_KEY_PEPPER, {
        organizationId: org.id,
        name: 'reader',
        scopes: ['events:read'],
      })
    ).key;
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

  function post(body: unknown, key = org.writeKey, contentType = 'application/json') {
    if (!app) throw new Error('setup did not complete');
    return app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${key}`, 'content-type': contentType },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  const VALID = {
    type: 'order.created',
    occurred_at: '2026-12-06T10:15:30Z',
    data: { order_id: '8812', total_cents: 4599, currency: 'USD' },
  };

  it('accepts an event: 202, Location, the §13.3 body, and both rows in one transaction', async () => {
    const response = await post(VALID);

    expect(response.statusCode).toBe(202);
    const body = response.json<Accepted>();
    expect(Object.keys(body).sort()).toEqual(['created_at', 'id', 'status', 'type']);
    expect(body.id).toMatch(/^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    expect(body.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(body).toMatchObject({ type: 'order.created', status: 'accepted' });
    expect(response.headers.location).toBe(`/v1/events/${body.id}`);

    const eventId = uuidFromTypeId('evt', body.id);
    const { rows } = await db().query<{
      organization_id: string;
      api_key_id: string;
      event_type: string;
      payload: unknown;
      payload_bytes: number;
      occurred_at: Date;
      same_transaction: boolean;
    }>(
      `SELECT e.organization_id::text, e.api_key_id::text, e.event_type, e.payload,
              e.payload_bytes, e.occurred_at, e.xmin = o.xmin AS same_transaction
       FROM events e JOIN outbox_messages o
         ON o.organization_id = e.organization_id AND o.aggregate_id = e.id
       WHERE e.id = $1`,
      [eventId],
    );
    expect(rows).toEqual([
      {
        organization_id: org.id, // from the key, not the request
        api_key_id: org.writeKeyId,
        event_type: 'order.created',
        payload: VALID.data,
        payload_bytes: Buffer.byteLength(JSON.stringify(VALID.data)),
        occurred_at: new Date(VALID.occurred_at),
        same_transaction: true,
      },
    ]);
  });

  it('accepts an event without occurred_at', async () => {
    const response = await post({ type: 'user.registered', data: {} });
    expect(response.statusCode).toBe(202);
  });

  it.each([
    ['an invalid type', { ...VALID, type: 'Order.Created' }, ['type']],
    ['data as an array', { ...VALID, data: [1] }, ['data']],
    ['missing data', { type: 'order.created' }, ['data']],
    ['an unknown field', { ...VALID, payload: {} }, ['payload']],
    ['a date-only occurred_at', { ...VALID, occurred_at: '2026-12-06' }, ['occurred_at']],
  ])('rejects %s with 400 validation_failed', async (_label, body, paths) => {
    const response = await post(body);

    expect(response.statusCode).toBe(400);
    const problem = response.json<Problem>();
    expect(problem.code).toBe('validation_failed');
    expect(problem.errors?.map((error) => error.path)).toEqual(paths);
  });

  it('rejects data nested deeper than 32 levels', async () => {
    let data: Record<string, unknown> = {};
    for (let i = 1; i < 33; i++) data = { child: data };

    const response = await post({ type: 'a.b', data });

    expect(response.statusCode).toBe(400);
    expect(response.json<Problem>().errors).toEqual([
      { path: 'data', message: 'must not nest deeper than 32 levels' },
    ]);
  });

  it('rejects a body over 256 KiB with 413 before parsing it', async () => {
    const response = await post({ type: 'a.b', data: { blob: 'x'.repeat(262_144) } });
    expect(response.statusCode).toBe(413);
    expect(response.json<Problem>().code).toBe('payload_too_large');
  });

  it('requires the events:write scope', async () => {
    const response = await post(VALID, org.readKey);
    expect(response.statusCode).toBe(403);
    expect(response.json<Problem>().code).toBe('insufficient_scope');
  });

  it('requires an API key', async () => {
    if (!app) throw new Error('setup did not complete');
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(VALID),
    });
    expect(response.statusCode).toBe(401);
  });

  it('writes nothing when a request is rejected', async () => {
    const before = await db().query<{ n: string }>('SELECT count(*) AS n FROM events');

    await post({ ...VALID, type: 'BAD' });
    await post(VALID, org.readKey);

    const after = await db().query<{ n: string }>('SELECT count(*) AS n FROM events');
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});

describe('POST /v1/events outside the api role', () => {
  it('is not mounted in a worker-only process', async () => {
    const app = await createApp(testConfig({ roles: ['worker'] }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/events', payload: {} });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
