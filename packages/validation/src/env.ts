import { z } from 'zod';

export type EnvSource = Record<string, string | undefined>;

export class EnvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvValidationError';
  }
}

/**
 * Formats env validation issues as "NAME: reason" lines.
 * Never includes the received value, so secrets cannot leak into logs.
 */
export function formatEnvIssues(error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    const reason = /received undefined/.test(issue.message)
      ? 'is required'
      : issue.message;
    return `  - ${name}: ${reason}`;
  });
  return `Invalid environment configuration:\n${lines.join('\n')}`;
}

export function parseEnv<S extends z.ZodType>(
  schema: S,
  source: EnvSource,
): z.output<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(formatEnvIssues(result.error));
  }
  return result.data;
}

export interface EnvExitHooks {
  report(message: string): void;
  exit(code: number): never;
}

const defaultHooks: EnvExitHooks = {
  report: (message) => console.error(message),
  exit: (code) => process.exit(code),
};

/** Parses env; on failure prints the safe message and exits with code 1. */
export function parseEnvOrExit<S extends z.ZodType>(
  schema: S,
  source: EnvSource,
  hooks: EnvExitHooks = defaultHooks,
): z.output<S> {
  try {
    return parseEnv(schema, source);
  } catch (error) {
    if (error instanceof EnvValidationError) {
      hooks.report(error.message);
      return hooks.exit(1);
    }
    throw error;
  }
}
