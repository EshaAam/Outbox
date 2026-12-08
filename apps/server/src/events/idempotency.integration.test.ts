import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { uuidFromTypeId } from '@outbox/contracts';
import type { PrismaClient } from '@outbox/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createApp } from '../app.js';
import { issueApiKey } from '../auth/issue-api-key.js';
import { PRISMA } from '../database/database.module.js';
import { TEST_API_KEY_PEPPER, testConfig, uniqueSlug } from '../testing/test-config.js';

interface Accepted {
  id: string;
  type: string;
  created_at: string;
  status: string;
}

describe('Idempotency-Key on POST /v1/events against a real PostgreSQL', () => {
  let app: NestFastifyApplication | undefined;
  let sql: pg.Pool | undefined;
  const keys = { a1: '', a2: '', b: '' };
  const orgs = { a: '', b: '' };

  beforeAll(async () => {
    app = await createApp(testConfig({ databaseUrl: inject('databaseUrl') }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    sql = new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 });

    const prisma = app.get<PrismaClient>(PRISMA);
    const issue = async (organizationId: string) =>
      (
        await issueApiKey(prisma, TEST_API_KEY_PEPPER, {
          organizationId,
          name: 'writer',
          scopes: ['events:write'],
        })
      ).key;
    orgs.a = (
      await prisma.organization.create({ data: { name: 'A', slug: uniqueSlug('org-a') } })
    ).id;
    orgs.b = (
      await prisma.organization.create({ data: { name: 'B', slug: uniqueSlug('org-b') } })
    ).id;
    keys.a1 = await issue(orgs.a);
    keys.a2 = await issue(orgs.a);
    keys.b = await issue(orgs.b);
  }, 180_000);

  afterAll(async () => {
    await sql?.end();
    await app?.close();
  });

  function post(body: unknown, idempotencyKey: string | undefined, apiKey = keys.a1) {
    if (!app) throw new Error('setup did not complete');
    return app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
      },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  function db(): pg.Pool {
    if (!sql) throw new Error('setup did not complete');
    return sql;
  }

  async function counts(idempotencyKey: string): Promise<{ events: number; outbox: number }> {
    const { rows } = await db().query<{ events: string; outbox: string }>(
      `SELECT count(DISTINCT e.id) AS events, count(o.id) AS outbox
       FROM events e LEFT JOIN outbox_messages o
         ON o.organization_id = e.organization_id AND o.aggregate_id = e.id
       WHERE e.idempotency_key = $1
         -- This file's organizations only: other test files share the database.
         AND e.organization_id = ANY($2::uuid[])`,
      [idempotencyKey, [orgs.a, orgs.b]],
    );
    return { events: Number(rows[0]?.events), outbox: Number(rows[0]?.outbox) };
  }

  const BODY = { type: 'order.created', data: { order_id: '8812', total_cents: 4599 } };

  it('replays the original event for a retry: 200, same body, Idempotent-Replayed', async () => {
    const first = await post(BODY, 'retry-1');
    const second = await post(BODY, 'retry-1');

    expect(first.statusCode).toBe(202);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json<Accepted>()).toEqual(first.json<Accepted>());
    expect(second.headers.location).toBe(first.headers.location);
    expect(await counts('retry-1')).toEqual({ events: 1, outbox: 1 });
  });

  it('treats the same request with different key order and whitespace as a retry', async () => {
    await post('{"type":"a.b","data":{"x":1,"y":[1,2]}}', 'reorder-1');
    const retry = await post('{ "data": { "y": [1, 2], "x": 1 }, "type": "a.b" }', 'reorder-1');

    expect(retry.statusCode).toBe(200);
    expect(await counts('reorder-1')).toEqual({ events: 1, outbox: 1 });
  });

  it('refuses the same key with a different request: 422 idempotency_key_reused', async () => {
    await post(BODY, 'reused-1');
    const different = await post({ ...BODY, data: { order_id: '9999' } }, 'reused-1');

    expect(different.statusCode).toBe(422);
    expect(different.json<{ code: string }>().code).toBe('idempotency_key_reused');
    expect(await counts('reused-1')).toEqual({ events: 1, outbox: 1 });
  });

  it('scopes keys to the organization: another org with the same key gets its own event', async () => {
    const inA = await post(BODY, 'shared-key');
    const inB = await post(BODY, 'shared-key', keys.b);

    expect(inA.statusCode).toBe(202);
    expect(inB.statusCode).toBe(202);
    expect(inB.json<Accepted>().id).not.toBe(inA.json<Accepted>().id);
    expect(await counts('shared-key')).toEqual({ events: 2, outbox: 2 });
  });

  it('replays across API keys of the same organization', async () => {
    const first = await post(BODY, 'cross-key');
    const second = await post(BODY, 'cross-key', keys.a2);

    expect(second.statusCode).toBe(200);
    expect(second.json<Accepted>().id).toBe(first.json<Accepted>().id);
  });

  it('creates exactly one event when 50 identical requests race', async () => {
    const responses = await Promise.all(Array.from({ length: 50 }, () => post(BODY, 'race-50')));

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses.filter((status) => status === 202)).toHaveLength(1);
    expect(statuses.filter((status) => status === 200)).toHaveLength(49);
    const ids = new Set(responses.map((response) => response.json<Accepted>().id));
    expect(ids.size).toBe(1);
    expect(await counts('race-50')).toEqual({ events: 1, outbox: 1 });

    // The stored hash is what later retries are compared against.
    const [id] = ids;
    const { rows } = await db().query<{ hash_bytes: number }>(
      'SELECT octet_length(request_hash) AS hash_bytes FROM events WHERE id = $1',
      [uuidFromTypeId('evt', id ?? '')],
    );
    expect(rows[0]?.hash_bytes).toBe(32);
  });

  it('without a key, identical requests create separate events', async () => {
    const first = await post(BODY, undefined);
    const second = await post(BODY, undefined);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json<Accepted>().id).not.toBe(first.json<Accepted>().id);
  });

  it.each([
    ['too long', 'x'.repeat(256)],
    ['containing spaces', 'two words'],
  ])('rejects a key %s with 400 on the header', async (_label, key) => {
    const response = await post(BODY, key);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe(
      'headers.idempotency-key',
    );
  });
});
