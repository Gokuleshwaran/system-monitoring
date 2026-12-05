import {
  parseEnvOrExit,
  type EnvExitHooks,
  type EnvSource,
} from '@smd/validation/env';
import { z } from 'zod';

/** Logging settings. They are needed by every command, including `diagnostics`, which has no API URL. */
export const logEnvSchema = z.object({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Where the rotating log file goes. Without it the agent logs to standard error only. */
  AGENT_LOG_DIR: z.string().min(1).optional(),
  /** Size of one log file before it rotates (1 KiB to 100 MiB). */
  AGENT_LOG_MAX_FILE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(100 * 1024 * 1024)
    .default(5 * 1024 * 1024),
  /** Files kept, including the current one. Total log storage is at most MAX_FILE_BYTES * MAX_FILES. */
  AGENT_LOG_MAX_FILES: z.coerce.number().int().min(1).max(20).default(5),
});

export const envSchema = logEnvSchema.extend({
  API_BASE_URL: z.url().refine((value) => value.startsWith('https://'), {
    message: 'must be an https:// URL',
  }),
  /** An extra PEM file of trusted CA certificates (a private CA), added to the operating system's store. */
  AGENT_CA_FILE: z.string().min(1).optional(),
  /** Where the local SQLite queue is kept (E7-16). Without it a per-OS default is used. */
  AGENT_QUEUE_DIR: z.string().min(1).optional(),
});

export type Env = z.output<typeof envSchema>;
export type LogEnv = z.output<typeof logEnvSchema>;

/** Validates the environment at startup; exits with code 1 and a safe message on failure. */
export function loadEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): Env {
  return parseEnvOrExit(envSchema, source, hooks);
}

/** Only the logging settings, for commands that do not talk to the API. */
export function loadLogEnv(
  source: EnvSource = process.env,
  hooks?: EnvExitHooks,
): LogEnv {
  return parseEnvOrExit(logEnvSchema, source, hooks);
}
