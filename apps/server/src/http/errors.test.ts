import {
  BadRequestException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { ApiError, ERROR_CATALOGUE, toApiError, toProblem } from './errors.js';
import { requestIdFrom } from './request-id.js';

describe('toApiError', () => {
  it('passes ApiError through unchanged', () => {
    const error = new ApiError('validation_failed', 'bad type', [{ path: 'type', message: 'x' }]);
    expect(toApiError(error)).toBe(error);
  });

  it.each([
    ['FST_ERR_CTP_BODY_TOO_LARGE', 'payload_too_large'],
    ['FST_ERR_CTP_INVALID_MEDIA_TYPE', 'unsupported_media_type'],
    ['FST_ERR_CTP_INVALID_JSON_BODY', 'malformed_json'],
    ['FST_ERR_CTP_EMPTY_JSON_BODY', 'malformed_json'],
  ])('maps Fastify %s to %s', (code, expected) => {
    expect(toApiError(Object.assign(new Error('x'), { code })).code).toBe(expected);
  });

  // What the real app sees: Nest's adapter wraps Fastify's 4xx errors in an
  // HttpException with the original as `cause` (found via the HTTP tests).
  it.each([
    ['FST_ERR_CTP_INVALID_JSON_BODY', 400, 'malformed_json'],
    ['FST_ERR_CTP_EMPTY_JSON_BODY', 400, 'malformed_json'],
    ['FST_ERR_CTP_BODY_TOO_LARGE', 413, 'payload_too_large'],
    ['FST_ERR_CTP_INVALID_MEDIA_TYPE', 415, 'unsupported_media_type'],
  ])('maps %s wrapped by Nest (status %i) to %s', (code, status, expected) => {
    const wrapped = new HttpException('x', status, {
      cause: Object.assign(new Error('x'), { code, statusCode: status }),
    });
    expect(toApiError(wrapped).code).toBe(expected);
  });

  it("maps Fastify's JSON SyntaxError (statusCode 400) to malformed_json", () => {
    const error = Object.assign(new SyntaxError('Unexpected end'), { statusCode: 400 });
    expect(toApiError(error).code).toBe('malformed_json');
  });

  it.each<[HttpException, string]>([
    [new NotFoundException(), 'not_found'],
    [new PayloadTooLargeException(), 'payload_too_large'],
    [new BadRequestException(), 'bad_request'],
  ])('maps Nest %o to %s', (exception, expected) => {
    expect(toApiError(exception).code).toBe(expected);
  });

  it.each([
    new Error('database password is hunter2'),
    new SyntaxError('not from the JSON parser'),
    'a thrown string',
    undefined,
    { code: 'ECONNREFUSED' },
  ])('turns anything else (%o) into internal_error without detail', (thrown) => {
    const error = toApiError(thrown);
    expect(error.code).toBe('internal_error');
    expect(error.detail).toBeUndefined();
  });
});

describe('toProblem', () => {
  it('builds RFC 9457 fields plus code and request_id', () => {
    const problem = toProblem(
      new ApiError('validation_failed', 'type is invalid', [{ path: 'type', message: 'bad' }]),
      'req_1',
    );

    expect(problem).toEqual({
      type: 'https://github.com/EshaAam/Outbox/blob/main/docs/errors.md#validation_failed',
      title: 'Request validation failed',
      status: 400,
      code: 'validation_failed',
      detail: 'type is invalid',
      request_id: 'req_1',
      errors: [{ path: 'type', message: 'bad' }],
    });
  });

  it('omits detail and errors when there are none', () => {
    expect(Object.keys(toProblem(new ApiError('not_found'), 'r'))).toEqual([
      'type',
      'title',
      'status',
      'code',
      'request_id',
    ]);
  });

  it('every catalogued code has a 4xx or 5xx status', () => {
    for (const { status } of Object.values(ERROR_CATALOGUE)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });
});

describe('requestIdFrom', () => {
  const GENERATED = /^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it.each(['abc-123', 'trace.id:42_x', 'a'.repeat(128)])('keeps a safe inbound ID: %s', (id) => {
    expect(requestIdFrom(id)).toBe(id);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'a'.repeat(129)],
    ['header injection', 'abc\r\nset-cookie: x=1'],
    ['spaces', 'has spaces'],
    ['repeated header', ['a', 'b']],
  ])('generates a new ID when inbound is %s', (_label, header) => {
    expect(requestIdFrom(header)).toMatch(GENERATED);
  });
});
