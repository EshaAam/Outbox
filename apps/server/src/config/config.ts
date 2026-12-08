import { z } from 'zod';

export const ROLES = ['api', 'dispatcher', 'worker'] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly roles: readonly Role[];
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  /** Server-side secret mixed into every API-key hash (design §7.3). Never log it. */
  readonly apiKeyPepper: string;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly shutdownTimeoutMs: number;
  readonly allowPrivateTargets: boolean;
  readonly allowInsecureHttp: boolean;
  /** Raw failpoint spec; parsed by the failpoint registry when it exists (M3/M4). */
  readonly failpoints: string | undefined;
}

/**
 * The pepper documented in .env.example and used by docker compose for local
 * development. Anyone can read it, so production refuses to start with it.
 */
export const DEVELOPMENT_API_KEY_PEPPER = 'dev-only-api-key-pepper-never-use-in-production';

export type ConfigResult = { ok: true; config: AppConfig } | { ok: false; errors: string[] };

// Exactly "true" or "false". A typo such as "ture" must fail loudly rather than
// silently meaning false, in every environment.
const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const roles = z
  .string()
  .default(ROLES.join(','))
  .transform((raw) =>
    raw
      .split(',')
      .map((role) => role.trim())
      .filter((role) => role !== ''),
  )
  .pipe(
    z
      .array(z.enum(ROLES))
      .nonempty('at least one role is required')
      .refine((list) => new Set(list).size === list.length, 'roles must not repeat'),
  );

const databaseUrl = z.string({ error: 'is required' }).refine(
  (value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === 'postgres:' || protocol === 'postgresql:';
    } catch {
      return false;
    }
  },
  // Never echo the value: it contains the database password.
  'must be a postgres:// or postgresql:// URL',
);

const apiKeyPepper = z
  .string({ error: 'is required' })
  // 256 bits: as strong as the HMAC-SHA256 it keys.
  .refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'must be at least 32 bytes');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    OUTBOX_ROLES: roles,
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: databaseUrl,
    OUTBOX_API_KEY_PEPPER: apiKeyPepper,
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
    OUTBOX_ALLOW_PRIVATE_TARGETS: booleanFlag,
    OUTBOX_ALLOW_INSECURE_HTTP: booleanFlag,
    OUTBOX_FAILPOINTS: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    // Dev-only escape hatches (design §12.5 item 6, §15.4). An explicit "false"
    // is harmless and allowed; only an enabled flag is refused.
    for (const flag of ['OUTBOX_ALLOW_PRIVATE_TARGETS', 'OUTBOX_ALLOW_INSECURE_HTTP'] as const) {
      if (env[flag]) {
        ctx.addIssue({
          code: 'custom',
          path: [flag],
          message: 'is a development-only flag and must not be true in production',
        });
      }
    }
    if (env.OUTBOX_API_KEY_PEPPER === DEVELOPMENT_API_KEY_PEPPER) {
      ctx.addIssue({
        code: 'custom',
        path: ['OUTBOX_API_KEY_PEPPER'],
        message: 'is the public development value and must not be used in production',
      });
    }
    if (env.OUTBOX_FAILPOINTS !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['OUTBOX_FAILPOINTS'],
        message: 'failpoints are a test-only feature and must not be set in production',
      });
    }
  });

/**
 * Validates the process environment once, at startup. Pure: takes the env as an
 * argument so tests never touch process.env.
 *
 * Error messages name the variable and the rule, never the value, because values
 * such as DATABASE_URL carry secrets.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ConfigResult {
  // Treat empty strings as unset, so `PORT=` in a .env file falls back to the
  // default instead of failing as "not a number".
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ''),
  );

  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => {
        const path = issue.path.map(String).join('.');
        return `${path === '' ? '(environment)' : path}: ${issue.message}`;
      }),
    };
  }

  const values = parsed.data;
  return {
    ok: true,
    config: {
      nodeEnv: values.NODE_ENV,
      roles: values.OUTBOX_ROLES,
      host: values.HOST,
      port: values.PORT,
      databaseUrl: values.DATABASE_URL,
      apiKeyPepper: values.OUTBOX_API_KEY_PEPPER,
      logLevel: values.LOG_LEVEL,
      shutdownTimeoutMs: values.SHUTDOWN_TIMEOUT_MS,
      allowPrivateTargets: values.OUTBOX_ALLOW_PRIVATE_TARGETS,
      allowInsecureHttp: values.OUTBOX_ALLOW_INSECURE_HTTP,
      failpoints: values.OUTBOX_FAILPOINTS,
    },
  };
}
