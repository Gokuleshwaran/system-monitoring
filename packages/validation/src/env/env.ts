import { readFileSync } from 'node:fs';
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

/**
 * The `NAME_FILE` convention for secrets (E10-10): when `NAME_FILE` names a file (a Docker secret, normally under
 * `/run/secrets`), its content becomes `NAME`. Setting both is an error, the path must be absolute, and an empty or
 * unreadable file is an error. Messages name the variable and never include a value or the file content.
 */
export function resolveFileSecrets(
  source: EnvSource,
  names: readonly string[],
  readText: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): EnvSource {
  const resolved: EnvSource = { ...source };
  const problems: string[] = [];
  for (const name of names) {
    const fileVar = `${name}_FILE`;
    const path = source[fileVar];
    if (path === undefined || path === '') continue;
    if (source[name] !== undefined && source[name] !== '') {
      problems.push(`  - ${name}: set both as ${name} and ${fileVar}; use one`);
      continue;
    }
    if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) {
      problems.push(`  - ${fileVar}: must be an absolute path`);
      continue;
    }
    let text: string;
    try {
      text = readText(path);
    } catch {
      problems.push(`  - ${fileVar}: the file cannot be read`);
      continue;
    }
    const value = text.replace(/\r?\n$/, '');
    if (value === '') {
      problems.push(`  - ${fileVar}: the file is empty`);
      continue;
    }
    resolved[name] = value;
  }
  if (problems.length > 0) {
    throw new EnvValidationError(
      `Invalid environment configuration:\n${problems.join('\n')}`,
    );
  }
  return resolved;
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
  options: { readonly fileSecrets?: readonly string[] } = {},
): z.output<S> {
  try {
    return parseEnv(
      schema,
      options.fileSecrets === undefined
        ? source
        : resolveFileSecrets(source, options.fileSecrets),
    );
  } catch (error) {
    if (error instanceof EnvValidationError) {
      hooks.report(error.message);
      return hooks.exit(1);
    }
    throw error;
  }
}
