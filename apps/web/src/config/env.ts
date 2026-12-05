import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
import { z } from 'zod';

// Browser-visible configuration: only NEXT_PUBLIC_* variables belong here.
// An empty variable counts as not set (a Docker build argument that is passed but left empty).
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (value === '' ? undefined : value),
    schema.optional(),
  );

export const envSchema = z
  .object({
    NEXT_PUBLIC_API_BASE_URL: z.url().default('http://localhost:4000'),
    /** Supabase Auth in the browser (sign-in only): the project URL and the public anon key. Never a service-role key. */
    NEXT_PUBLIC_SUPABASE_URL: optional(z.url()),
    NEXT_PUBLIC_SUPABASE_ANON_KEY: optional(z.string().min(20)),
  })
  .refine(
    (env) =>
      (env.NEXT_PUBLIC_SUPABASE_URL === undefined) ===
      (env.NEXT_PUBLIC_SUPABASE_ANON_KEY === undefined),
    {
      message:
        'NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set together',
      path: ['NEXT_PUBLIC_SUPABASE_URL'],
    },
  );

export type Env = z.output<typeof envSchema>;

/** Validates the public environment; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks);
}
