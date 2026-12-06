import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
import { parseTrustedProxy } from '@smd/validation';
import { z } from 'zod';

/**
 * The browser origins that may call the dashboard routes (CORS). Exact origins only: no wildcard, no path.
 * A comma-separated list; empty means no browser origin is allowed.
 */
export const webOriginsSchema = z
  .string()
  .default('')
  .transform((text, ctx) => {
    const origins: string[] = [];
    for (const raw of text.split(',')) {
      const value = raw.trim();
      if (value === '') continue;
      let origin: string | null;
      try {
        origin = new URL(value).origin;
      } catch {
        origin = null;
      }
      if (origin === null || origin === 'null' || origin !== value) {
        ctx.addIssue({
          code: 'custom',
          message:
            'must be a list of exact origins such as https://dash.example.com',
        });
        return z.NEVER;
      }
      origins.push(origin);
    }
    return origins;
  });

/**
 * The reverse proxies whose `X-Forwarded-*` headers are believed (E6-11): a comma-separated list of IPv4 addresses
 * or networks (/16 or smaller). Empty (the default) trusts no proxy, so the forwarded headers are ignored.
 */
export const trustedProxiesSchema = z
  .string()
  .default('')
  .transform((text, ctx) => {
    const proxies: string[] = [];
    for (const raw of text.split(',')) {
      const value = raw.trim();
      if (value === '') continue;
      const parsed = parseTrustedProxy(value);
      if (!parsed.ok) {
        ctx.addIssue({ code: 'custom', message: parsed.message });
        return z.NEVER;
      }
      proxies.push(parsed.cidr);
    }
    return proxies;
  });

// The password the local development database gives the API role. It is in the repository, so it is never a secret.
const DEV_DATABASE_PASSWORD = 'smd_api_dev_only';

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    WEB_ORIGINS: webOriginsSchema,
    TRUSTED_PROXIES: trustedProxiesSchema,
    // Plain HTTP is refused unless this is false. It defaults to true in production and cannot be switched off there.
    REQUIRE_HTTPS: z.enum(['true', 'false']).optional(),
    SUPABASE_URL: z.url(),
    // Only for a project that still signs tokens with the legacy shared secret (HS256). Without it, tokens are
    // verified against the project's published keys. Secret: never log it, never commit it.
    SUPABASE_JWT_SECRET: z
      .string()
      .min(32, 'must be at least 32 characters')
      .optional(),
    // Secret: the pooler connection of the least-privilege role `smd_api` (decision R). The API holds no
    // Supabase admin key. Never log it, never commit it.
    DATABASE_URL: z.string().min(1, 'must not be empty'),
    // Optional PEM file with the CA that signed the pooler's certificate; verification is never switched off.
    DATABASE_CA_FILE: z.string().min(1).optional(),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(20).default(10),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.REQUIRE_HTTPS === 'false') {
        ctx.addIssue({
          code: 'custom',
          path: ['REQUIRE_HTTPS'],
          message: 'cannot be false in production',
        });
      }
      if (env.DATABASE_URL.includes(DEV_DATABASE_PASSWORD)) {
        // The value itself is never echoed.
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message:
            'uses the development password, which is not allowed in production',
        });
      }
    }
  })
  .transform((env) => ({
    ...env,
    REQUIRE_HTTPS:
      env.REQUIRE_HTTPS === undefined
        ? env.NODE_ENV === 'production'
        : env.REQUIRE_HTTPS === 'true',
  }));

export type Env = z.output<typeof envSchema>;

/** Variables that may be given as `<NAME>_FILE` (a Docker secret) instead of the value itself (E10-10). */
export const FILE_SECRETS = ['DATABASE_URL', 'SUPABASE_JWT_SECRET'] as const;

/** Validates the environment at startup; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks, {
    fileSecrets: FILE_SECRETS,
  });
}
