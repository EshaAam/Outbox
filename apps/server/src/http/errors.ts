import { HttpException } from '@nestjs/common';

/**
 * Every error the API can return, with its HTTP status. `code` is the stable,
 * machine-readable part of the contract (clients branch on it); titles may be
 * reworded. Mirrored in docs/errors.md, which the problem `type` URIs point to.
 * Later tasks add their own codes here.
 */
export const ERROR_CATALOGUE = {
  bad_request: { status: 400, title: 'Bad request' },
  malformed_json: { status: 400, title: 'Malformed JSON body' },
  validation_failed: { status: 400, title: 'Request validation failed' },
  invalid_cursor: { status: 400, title: 'Invalid cursor' },
  invalid_credentials: { status: 401, title: 'Invalid credentials' },
  insufficient_scope: { status: 403, title: 'Insufficient scope' },
  not_found: { status: 404, title: 'Resource not found' },
  payload_too_large: { status: 413, title: 'Payload too large' },
  unsupported_media_type: { status: 415, title: 'Unsupported media type' },
  idempotency_key_reused: { status: 422, title: 'Idempotency key reused' },
  rate_limited: { status: 429, title: 'Too many requests' },
  internal_error: { status: 500, title: 'Internal server error' },
} as const satisfies Record<string, { status: number; title: string }>;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;

// The project owns no domain ($0 rule), so `type` points at the error docs in
// the public repository: a real, dereferenceable URI that we control.
const ERROR_DOCS = 'https://github.com/EshaAam/Outbox/blob/main/docs/errors.md#';

export interface FieldError {
  readonly path: string;
  readonly message: string;
}

/** RFC 9457 problem details, plus our stable `code` and the request ID. */
export interface Problem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail?: string;
  readonly request_id: string;
  readonly errors?: readonly FieldError[];
}

/** The error application code throws to produce a specific problem response. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    readonly fieldErrors?: readonly FieldError[],
    readonly headers?: Readonly<Record<string, string>>,
  ) {
    super(detail ?? ERROR_CATALOGUE[code].title);
    this.name = 'ApiError';
  }
}

export function toProblem(error: ApiError, requestId: string): Problem {
  const { status, title } = ERROR_CATALOGUE[error.code];
  return {
    type: `${ERROR_DOCS}${error.code}`,
    title,
    status,
    code: error.code,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    request_id: requestId,
    ...(error.fieldErrors === undefined ? {} : { errors: error.fieldErrors }),
  };
}

// Fastify reports body-parsing failures with these codes before any Nest code
// runs, so they're recognized here rather than in a controller.
const FASTIFY_CODES: Readonly<Record<string, ErrorCode>> = {
  FST_ERR_CTP_BODY_TOO_LARGE: 'payload_too_large',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'unsupported_media_type',
  FST_ERR_CTP_INVALID_JSON_BODY: 'malformed_json',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'malformed_json',
};

const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  404: 'not_found',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

/**
 * Maps anything thrown to an ApiError. Pure, so every branch is unit-tested.
 * Unknown errors become internal_error with no detail: their messages can
 * contain internals or user data, and they go to the log, not the client.
 */
export function toApiError(exception: unknown): ApiError {
  if (exception instanceof ApiError) return exception;

  // Nest's Fastify adapter wraps Fastify's 4xx errors in an HttpException and
  // keeps the original as `cause`, so look at both.
  const candidates =
    exception instanceof HttpException && exception.cause !== undefined
      ? [exception, exception.cause]
      : [exception];
  for (const candidate of candidates) {
    const fastifyCode = errorProperty(candidate, 'code');
    if (typeof fastifyCode === 'string' && fastifyCode in FASTIFY_CODES) {
      return new ApiError(FASTIFY_CODES[fastifyCode] ?? 'bad_request');
    }
    // JSON.parse failures from Fastify's parser carry statusCode 400.
    if (candidate instanceof SyntaxError && errorProperty(candidate, 'statusCode') === 400) {
      return new ApiError('malformed_json');
    }
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const mapped = STATUS_CODES[status];
    if (mapped !== undefined) return new ApiError(mapped);
    if (status >= 400 && status < 500) return new ApiError('bad_request');
  }

  return new ApiError('internal_error');
}

function errorProperty(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
