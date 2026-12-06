// The evaluator lease (E9-4): at most one worker evaluates at a time. The state lives in a table row, not in an
// advisory lock, because the pooler runs in transaction mode and a session lock would not survive. Both calls go
// through SQL functions the worker role may execute; the time is the database's.
import { randomUUID } from 'node:crypto';
import type { Queryable } from '../db/database.js';

export const LEASE_TTL_SECONDS = 45;

export interface Lease {
  readonly holder: string;
  /** True when this instance holds the lease after the call (it was free, expired, or already ours). */
  acquire(): Promise<boolean>;
  /** Frees the lease on a clean shutdown. Never throws. */
  release(): Promise<void>;
}

/** A holder name that is unique per process and says nothing about the host. */
export function newHolder(): string {
  return `worker-${randomUUID()}`;
}

export function createLease(db: Queryable, holder = newHolder()): Lease {
  return {
    holder,
    async acquire() {
      const rows = await db.query<{ held: boolean }>(
        'select app.acquire_evaluator_lease($1, $2) as held',
        [holder, LEASE_TTL_SECONDS],
      );
      return rows[0]?.held === true;
    },
    async release() {
      try {
        await db.query('select app.release_evaluator_lease($1)', [holder]);
      } catch {
        // The lease expires by itself within LEASE_TTL_SECONDS; a failed release must not block the shutdown.
      }
    },
  };
}
