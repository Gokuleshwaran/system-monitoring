// How the API (and, with its own role, the analytics worker) connects to Postgres (E7-3, decision R): through the
// Supabase pooler, as the least-privilege role `smd_api` (the worker: `smd_worker`), with TLS and certificate verification ALWAYS on. There is no option to skip verification. Only a
// loopback host (the local development database and the CI database, which have no TLS) may connect without TLS,
// and never in production.
import type { PoolConfig } from 'pg';

export class DatabaseConfigError extends Error {
  constructor(reason: string) {
    super(`The database configuration is not usable: ${reason}.`);
    this.name = 'DatabaseConfigError';
  }
}

export interface DatabaseSettings {
  readonly url: string;
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly poolMax: number;
  /** Which least-privilege role this process may connect as. The API uses `smd_api` (the default), the analytics worker `smd_worker`. */
  readonly role?: 'smd_api' | 'smd_worker';
  /** PEM text of an extra CA to trust (the pooler's certificate authority), already read from `DATABASE_CA_FILE`. */
  readonly caPem?: string | undefined;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// Never accepted for a remote host: they turn verification off or make it optional.
const WEAK_SSLMODES = new Set(['disable', 'allow', 'prefer', 'no-verify']);

export const STATEMENT_TIMEOUT_MS = 10_000;
export const CONNECTION_TIMEOUT_MS = 5_000;
export const IDLE_TIMEOUT_MS = 30_000;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase());
}

/** Builds the pool configuration. Throws `DatabaseConfigError` (never echoing the password) when it is unsafe. */
export function buildPoolConfig(settings: DatabaseSettings): PoolConfig {
  let url: URL;
  try {
    url = new URL(settings.url);
  } catch {
    throw new DatabaseConfigError('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new DatabaseConfigError(
      'DATABASE_URL must start with postgres:// or postgresql://',
    );
  }
  if (url.hostname === '')
    throw new DatabaseConfigError('DATABASE_URL has no host');
  if (decodeURIComponent(url.username) === '') {
    throw new DatabaseConfigError('DATABASE_URL has no user');
  }
  const user = decodeURIComponent(url.username).split('.')[0];
  // A pooler user looks like `smd_api.<project-ref>`; the role part must be the expected least-privilege role,
  // never a powerful one.
  const role = settings.role ?? 'smd_api';
  if (user !== role) {
    throw new DatabaseConfigError(`the database user must be the ${role} role`);
  }
  const database = url.pathname.replace(/^\//, '') || 'postgres';

  const loopback = isLoopbackHost(url.hostname);
  const sslmode = url.searchParams.get('sslmode');
  if (!loopback && sslmode !== null && WEAK_SSLMODES.has(sslmode)) {
    throw new DatabaseConfigError(
      'sslmode must verify the server certificate (not disable, allow, prefer or no-verify)',
    );
  }
  if (loopback && settings.nodeEnv === 'production') {
    throw new DatabaseConfigError(
      'a loopback database is not allowed in production',
    );
  }
  const useTls = !loopback;

  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    ssl: useTls
      ? {
          rejectUnauthorized: true,
          servername: url.hostname,
          ...(settings.caPem === undefined ? {} : { ca: settings.caPem }),
        }
      : false,
    max: settings.poolMax,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    // Client-side limit, a little above the role's own statement timeout (8 s), so the server cancels first.
    query_timeout: STATEMENT_TIMEOUT_MS,
    application_name: role === 'smd_worker' ? 'smd-worker' : 'smd-api',
    allowExitOnIdle: false,
  };
}
