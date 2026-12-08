import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BODY_LIMIT_BYTES, createApp } from '../app.js';
import type { AppConfig } from '../config/config.js';
import { ApiError } from './errors.js';

/** Test-only routes that exercise each error path through the real app. */
@Controller('v1/test-fixtures')
class FixtureController {
  @Post('echo')
  echo(@Body() body: unknown): { received: unknown } {
    return { received: body };
  }

  @Get('api-error')
  apiError(): never {
    throw new ApiError('validation_failed', 'type is invalid', [
      { path: 'type', message: 'Invalid format' },
    ]);
  }

  @Get('crash')
  crash(): never {
    throw new Error('internal detail: password=hunter2');
  }
}

@Module({ controllers: [FixtureController] })
class FixtureModule {}

const config: AppConfig = {
  nodeEnv: 'test',
  roles: ['api'],
  host: '127.0.0.1',
  port: 0,
  databaseUrl: 'postgres://outbox:outbox@127.0.0.1:1/outbox',
  logLevel: 'silent',
  shutdownTimeoutMs: 5000,
  allowPrivateTargets: false,
  allowInsecureHttp: false,
  failpoints: undefined,
};

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createApp(config, { imports: [FixtureModule] });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app.close();
});

interface ProblemBody {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  request_id: string;
  errors?: { path: string; message: string }[];
}

async function request(
  options: Parameters<NestFastifyApplication['inject']>[0],
): Promise<{ status: number; headers: Record<string, unknown>; body: ProblemBody; raw: string }> {
  const response = await app.inject(options);
  return {
    status: response.statusCode,
    headers: response.headers,
    raw: response.body,
    body: response.json<ProblemBody>(),
  };
}

function expectProblem(
  result: Awaited<ReturnType<typeof request>>,
  status: number,
  code: string,
): void {
  expect(result.status).toBe(status);
  expect(result.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(result.body).toMatchObject({ status, code });
  expect(result.body.type).toMatch(new RegExp(`/docs/errors\\.md#${code}$`));
  expect(result.body.request_id).toBe(result.headers['x-request-id']);
}

describe('problem+json responses', () => {
  it('unknown route: 404 not_found', async () => {
    expectProblem(await request({ method: 'GET', url: '/v1/no-such-route' }), 404, 'not_found');
  });

  it('malformed JSON: 400 malformed_json', async () => {
    const result = await request({
      method: 'POST',
      url: '/v1/test-fixtures/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"type": ',
    });
    expectProblem(result, 400, 'malformed_json');
  });

  it('empty JSON body: 400 malformed_json', async () => {
    const result = await request({
      method: 'POST',
      url: '/v1/test-fixtures/echo',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expectProblem(result, 400, 'malformed_json');
  });

  it('unsupported content type: 415 unsupported_media_type', async () => {
    const result = await request({
      method: 'POST',
      url: '/v1/test-fixtures/echo',
      headers: { 'content-type': 'application/xml' },
      payload: '<event/>',
    });
    expectProblem(result, 415, 'unsupported_media_type');
  });

  it('body over the limit: 413 payload_too_large', async () => {
    const result = await request({
      method: 'POST',
      url: '/v1/test-fixtures/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ data: 'x'.repeat(BODY_LIMIT_BYTES) }),
    });
    expectProblem(result, 413, 'payload_too_large');
  });

  it('a body just under the limit is accepted', async () => {
    const payload = JSON.stringify({ data: 'x'.repeat(BODY_LIMIT_BYTES - 100) });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/test-fixtures/echo',
      headers: { 'content-type': 'application/json' },
      payload,
    });
    expect(response.statusCode).toBe(201);
  });

  it('ApiError: its status, code, detail and field errors', async () => {
    const result = await request({ method: 'GET', url: '/v1/test-fixtures/api-error' });
    expectProblem(result, 400, 'validation_failed');
    expect(result.body.detail).toBe('type is invalid');
    expect(result.body.errors).toEqual([{ path: 'type', message: 'Invalid format' }]);
  });

  it('unexpected error: 500 internal_error that leaks nothing', async () => {
    const result = await request({ method: 'GET', url: '/v1/test-fixtures/crash' });
    expectProblem(result, 500, 'internal_error');
    expect(result.body.detail).toBeUndefined();
    expect(result.raw).not.toContain('hunter2');
    expect(result.raw).not.toContain('internal detail');
  });
});

describe('request IDs', () => {
  it('echoes a safe inbound x-request-id in the header and the problem body', async () => {
    const result = await request({
      method: 'GET',
      url: '/v1/no-such-route',
      headers: { 'x-request-id': 'client-trace-42' },
    });
    expect(result.headers['x-request-id']).toBe('client-trace-42');
    expect(result.body.request_id).toBe('client-trace-42');
  });

  it('replaces an unsafe inbound ID instead of echoing it', async () => {
    const unsafe = 'x'.repeat(200);
    const result = await request({
      method: 'GET',
      url: '/v1/no-such-route',
      headers: { 'x-request-id': unsafe },
    });
    expect(result.headers['x-request-id']).toMatch(/^req_[0-9a-f-]{36}$/);
    expect(result.raw).not.toContain(unsafe);
  });

  it('adds a generated ID to successful responses too', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toMatch(/^req_[0-9a-f-]{36}$/);
  });

  it('gives each request its own ID', async () => {
    const first = await app.inject({ method: 'GET', url: '/healthz' });
    const second = await app.inject({ method: 'GET', url: '/healthz' });
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });
});
