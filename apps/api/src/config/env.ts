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
  // Read by apps/api only. Never expose to the browser or the agent. Replaced by DATABASE_URL in E7-3 (decision R).
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1, 'must not be empty'),
});

export type Env = z.output<typeof envSchema>;

/** Validates the environment at startup; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks);
}
