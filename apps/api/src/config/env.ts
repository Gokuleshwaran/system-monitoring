import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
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

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  WEB_ORIGINS: webOriginsSchema,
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
});

export type Env = z.output<typeof envSchema>;

/** Validates the environment at startup; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks);
}
