// The worker's environment (E9-4). It has its own database URL (the role `smd_worker`) and needs no Supabase keys,
// no JWT secret and no web origins: it serves no dashboard user.
import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
import { z } from 'zod';

const DEV_DATABASE_PASSWORD = 'smd_worker_dev_only';

export const workerEnvSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    // Secret: the pooler connection of the least-privilege role `smd_worker`. Never log it, never commit it.
    WORKER_DATABASE_URL: z.string().min(1, 'must not be empty'),
    DATABASE_CA_FILE: z.string().min(1).optional(),
    WORKER_DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(5).default(2),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  })
  .superRefine((env, ctx) => {
    if (
      env.NODE_ENV === 'production' &&
      env.WORKER_DATABASE_URL.includes(DEV_DATABASE_PASSWORD)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WORKER_DATABASE_URL'],
        message:
          'uses the development password, which is not allowed in production',
      });
    }
  });

export type WorkerEnv = z.output<typeof workerEnvSchema>;

/** Validates the environment at startup; exits with code 1 and a safe message on failure. */
export function loadWorkerEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): WorkerEnv {
  return parseEnvOrExit(workerEnvSchema, source, hooks, {
    fileSecrets: ['WORKER_DATABASE_URL'],
  });
}
