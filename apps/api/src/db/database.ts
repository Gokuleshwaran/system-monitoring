// The database handle of the API (E7-3): a small wrapper around a `pg` pool. Every query is parameterized (the
// text is a constant, the values travel separately), every failure is a typed `DatabaseError`, and a transaction
// helper keeps BEGIN, COMMIT and ROLLBACK in one place. Route code never sees the pool or the driver.
import { Pool } from 'pg';
import type { PoolClient, PoolConfig, QueryResultRow } from 'pg';
import { toDatabaseError } from './errors.js';

export type Value = string | number | boolean | null | Date | readonly Value[];

export interface Queryable {
  /** Runs one parameterized statement and returns its rows. `text` must be a constant, never built from input. */
  query<T extends QueryResultRow>(
    text: string,
    values?: readonly Value[],
  ): Promise<T[]>;
}

export interface Database extends Queryable {
  /** The row, or null when there is none. Throws when the statement returns more than one. */
  maybeOne<T extends QueryResultRow>(
    text: string,
    values?: readonly Value[],
  ): Promise<T | null>;
  /** Runs `work` in one transaction: COMMIT when it returns, ROLLBACK when it throws. */
  transaction<R>(work: (tx: Queryable) => Promise<R>): Promise<R>;
  /** True when the database answers a trivial query within the timeout; never throws. */
  ping(timeoutMs?: number): Promise<boolean>;
  /** Waits for connections in use, closes the pool. Safe to call twice. */
  close(): Promise<void>;
}

const PING_TIMEOUT_MS = 2_000;

function wrap(client: Pick<PoolClient, 'query'>): Queryable {
  return {
    async query<T extends QueryResultRow>(
      text: string,
      values: readonly Value[] = [],
    ) {
      try {
        const result = await client.query<T>(text, [...values]);
        return result.rows;
      } catch (error) {
        throw toDatabaseError(error);
      }
    },
  };
}

export function createDatabase(config: PoolConfig): Database {
  const pool = new Pool(config);
  // An idle client that errors (the server restarted) must not crash the process: the pool drops it.
  pool.on('error', () => undefined);
  const direct = wrap(pool);
  let closing: Promise<void> | undefined;

  return {
    query: direct.query,
    async maybeOne<T extends QueryResultRow>(
      text: string,
      values?: readonly Value[],
    ) {
      const rows = await direct.query<T>(text, values);
      if (rows.length > 1) {
        throw toDatabaseError(new Error('Expected at most one row'));
      }
      return rows[0] ?? null;
    },
    async transaction<R>(work: (tx: Queryable) => Promise<R>): Promise<R> {
      let client: PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw toDatabaseError(error);
      }
      let released = false;
      const release = (broken?: Error): void => {
        if (released) return;
        released = true;
        client.release(broken);
      };
      try {
        await client.query('BEGIN');
        const result = await work(wrap(client));
        await client.query('COMMIT');
        release();
        return result;
      } catch (error) {
        let broken: Error | undefined;
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          // The connection is unusable: hand it back with the error so the pool discards it.
          broken =
            rollbackError instanceof Error
              ? rollbackError
              : new Error('rollback failed');
        }
        release(broken);
        throw toDatabaseError(error);
      }
    },
    async ping(timeoutMs = PING_TIMEOUT_MS) {
      try {
        await Promise.race([
          direct.query('select 1'),
          new Promise((_resolve, reject) => {
            setTimeout(
              () => reject(new Error('ping timed out')),
              timeoutMs,
            ).unref();
          }),
        ]);
        return true;
      } catch {
        return false;
      }
    },
    close() {
      closing ??= pool.end().catch(() => undefined);
      return closing;
    },
  };
}
