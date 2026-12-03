import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
import { z } from 'zod';

// Browser-visible configuration: only NEXT_PUBLIC_* variables belong here.
export const envSchema = z.object({
  NEXT_PUBLIC_API_BASE_URL: z.url().default('http://localhost:4000'),
});

export type Env = z.output<typeof envSchema>;

/** Validates the public environment; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks);
}
