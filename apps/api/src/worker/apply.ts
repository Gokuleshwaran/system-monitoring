// Sends the planned actions to the database (E9-5). The only write of the evaluator is `app.apply_alert_actions`:
// compare-and-set, the history and audit rows in the same transaction, and only for the holder of the lease.
import type { Queryable } from '../db/database.js';
import type { Action } from './lifecycle.js';

/** The database function refuses more than this per call. */
export const MAX_ACTIONS_PER_CALL = 500;

export type ApplyCounts = Readonly<Record<string, number>>;

interface ResultRow {
  result: { i: number; outcome: string }[] | null;
}

/** Applies the actions in chunks and returns how many ended in each outcome (ok, stale, conflict, cooldown, noop, invalid). */
export async function applyActions(
  db: Queryable,
  holder: string,
  actions: readonly Action[],
): Promise<ApplyCounts> {
  const counts: Record<string, number> = {};
  for (let at = 0; at < actions.length; at += MAX_ACTIONS_PER_CALL) {
    const chunk = actions.slice(at, at + MAX_ACTIONS_PER_CALL);
    const rows = await db.query<ResultRow>(
      'select app.apply_alert_actions($1, $2::jsonb) as result',
      [holder, JSON.stringify(chunk)],
    );
    for (const item of rows[0]?.result ?? []) {
      counts[item.outcome] = (counts[item.outcome] ?? 0) + 1;
    }
  }
  return counts;
}
