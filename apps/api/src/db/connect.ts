// Opens the database for the running API from the validated environment (E7-3).
import { readFileSync } from 'node:fs';
import type { Env } from '../config/env.js';
import { buildPoolConfig, DatabaseConfigError } from './config.js';
import { createDatabase } from './database.js';
import type { Database } from './database.js';

/** Reads `DATABASE_CA_FILE` (a PEM) when set; the message never includes the file content or the connection string. */
export function readCa(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    const text = readFileSync(path, 'utf8');
    if (!text.includes('-----BEGIN CERTIFICATE-----')) {
      throw new DatabaseConfigError(
        'DATABASE_CA_FILE contains no PEM certificate',
      );
    }
    return text;
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw error;
    throw new DatabaseConfigError('DATABASE_CA_FILE cannot be read');
  }
}

export function connectDatabase(env: Env): Database {
  return createDatabase(
    buildPoolConfig({
      url: env.DATABASE_URL,
      nodeEnv: env.NODE_ENV,
      poolMax: env.DATABASE_POOL_MAX,
      caPem: readCa(env.DATABASE_CA_FILE),
    }),
  );
}
