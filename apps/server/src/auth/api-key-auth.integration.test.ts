import { Controller, Get, Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PrismaClient } from '@outbox/db';
import { type MigratedPostgres, startMigratedPostgres } from '@outbox/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { PRISMA } from '../database/database.module.js';
import { TEST_API_KEY_PEPPER, testConfig } from '../testing/test-config.js';
import { hashApiKey } from './api-key.js';
import type { AuthContext } from './api-key-auth.service.js';
import { Auth, RequireScopes } from './auth.decorators.js';
import { issueApiKey } from './issue-api-key.js';

@Controller('v1/test-auth')
class AuthFixtureController {
  @Get('write')
  @RequireScopes('events:write')
  write(@Auth() auth: AuthContext): AuthContext {
    return auth;
  }

  @Get('read-and-write')
  @RequireScopes('events:read', 'events:write')
  readAndWrite(@Auth() auth: AuthContext): AuthContext {
    return auth;
  }

  // Deliberately undecorated: the guard must fail closed.
  @Get('forgotten')
  forgotten(): string {
    return 'should never be served';
  }
}

@Module({ controllers: [AuthFixtureController] })
class AuthFixtureModule {}

describe('API key authentication against a real PostgreSQL', () => {
  let database: MigratedPostgres | undefined;
  let app: NestFastifyApplication | undefined;
  let sql: pg.Pool | undefined;
  const org = { a: '', b: '' };
  const keys = { write: '', readOnly: '', revoked: '', expired: '', future: '', orgB: '' };
  const ids = { write: '' };

  beforeAll(async () => {
    database = await startMigratedPostgres();
    app = await createApp(testConfig({ databaseUrl: database.url }), {
      imports: [AuthFixtureModule],
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    sql = new pg.Pool({ connectionString: database.url, max: 2 });

    const prisma = app.get<PrismaClient>(PRISMA);
    org.a = (await prisma.organization.create({ data: { name: 'A', slug: 'org-a' } })).id;
    org.b = (await prisma.organization.create({ data: { name: 'B', slug: 'org-b' } })).id;
    const issue = (organizationId: string, scopes: Parameters<typeof issueApiKey>[2]['scopes']) =>
      issueApiKey(prisma, TEST_API_KEY_PEPPER, { organizationId, name: 'test', scopes });

    const write = await issue(org.a, ['events:write']);
    keys.write = write.key;
    ids.write = write.id;
    keys.readOnly = (await issue(org.a, ['events:read'])).key;
    keys.orgB = (await issue(org.b, ['events:write'])).key;

    const revoked = await issue(org.a, ['events:write']);
    await sql.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [revoked.id]);
    keys.revoked = revoked.key;

    // Expiry is judged by the database clock, so set it relative to now().
    const expired = await issue(org.a, ['events:write']);
    await sql.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [
      expired.id,
    ]);
    keys.expired = expired.key;
    const future = await issue(org.a, ['events:write']);
    await sql.query("UPDATE api_keys SET expires_at = now() + interval '1 hour' WHERE id = $1", [
      future.id,
    ]);
    keys.future = future.key;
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

  function call(path: string, authorization?: string) {
    if (!app) throw new Error('setup did not complete');
    return app.inject({
      method: 'GET',
      url: `/v1/test-auth/${path}`,
      headers: authorization === undefined ? {} : { authorization },
    });
  }

  it('accepts a valid key and resolves the organization from it', async () => {
    const response = await call('write', `Bearer ${keys.write}`);

    expect(response.statusCode).toBe(200);
    expect(response.json<AuthContext>()).toEqual({
      organizationId: org.a,
      apiKeyId: ids.write,
      scopes: ['events:write'],
    });
  });

  it("resolves another organization's key to that organization", async () => {
    const response = await call('write', `Bearer ${keys.orgB}`);
    expect(response.json<AuthContext>().organizationId).toBe(org.b);
  });

  it('accepts a key whose expiry is in the future', async () => {
    expect((await call('write', `Bearer ${keys.future}`)).statusCode).toBe(200);
  });

  it.each([
    ['no Authorization header', () => undefined],
    ['a non-Bearer scheme', () => `Basic ${keys.write}`],
    ['a malformed key', () => 'Bearer obx_sk_tooshort'],
    ['an unknown lookup prefix', () => `Bearer obx_sk_ZZZZZZZZ_${'a'.repeat(32)}`],
    ['a known prefix with the wrong secret', () => `Bearer ${keys.write.slice(0, -1)}X`],
    ['a revoked key', () => `Bearer ${keys.revoked}`],
    ['an expired key', () => `Bearer ${keys.expired}`],
  ])('rejects %s with 401 invalid_credentials', async (_label, header) => {
    const response = await call('write', header());

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.json<{ code: string }>().code).toBe('invalid_credentials');
  });

  it('gives every invalid key the same answer, so failures are indistinguishable', async () => {
    const details = new Set<string>();
    for (const key of [keys.revoked, keys.expired, `obx_sk_ZZZZZZZZ_${'a'.repeat(32)}`]) {
      const response = await call('write', `Bearer ${key}`);
      details.add(response.json<{ detail: string }>().detail);
    }
    expect(details.size).toBe(1);
  });

  it('rejects a valid key without the required scope with 403 insufficient_scope', async () => {
    const response = await call('write', `Bearer ${keys.readOnly}`);

    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string; detail: string }>()).toMatchObject({
      code: 'insufficient_scope',
      detail: 'This API key needs the scope: events:write',
    });
  });

  it('requires every listed scope', async () => {
    const response = await call('read-and-write', `Bearer ${keys.write}`);
    expect(response.statusCode).toBe(403);
    expect(response.json<{ detail: string }>().detail).toContain('events:read');
  });

  it('fails closed (500) on a route that declares no auth policy', async () => {
    const response = await call('forgotten', `Bearer ${keys.write}`);
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('should never be served');
  });

  it('stores only the peppered hash, never the key', async () => {
    const { rows } = await db().query<{ key_hash: Buffer; row_text: string }>(
      'SELECT key_hash, api_keys::text AS row_text FROM api_keys WHERE id = $1',
      [ids.write],
    );
    expect(rows[0]?.key_hash.equals(hashApiKey(keys.write, TEST_API_KEY_PEPPER))).toBe(true);
    expect(rows[0]?.row_text).not.toContain(keys.write.slice(16));
  });

  it('records last_used_at once, not on every request', async () => {
    const lastUsed = async () =>
      (
        await db().query<{ last_used_at: Date | null }>(
          'SELECT last_used_at FROM api_keys WHERE id = $1',
          [ids.write],
        )
      ).rows[0]?.last_used_at;

    await call('write', `Bearer ${keys.write}`);
    const first = await lastUsed();
    await call('write', `Bearer ${keys.write}`);

    expect(first).toBeInstanceOf(Date);
    expect(await lastUsed()).toEqual(first);
  });
});
