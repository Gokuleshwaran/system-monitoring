// One evaluation cycle (E9-4, E9-5): take the lease, read, evaluate, plan, apply. Evaluation and planning are pure
// (see evaluate.ts and lifecycle.ts); the only write is the single compare-and-set `app.apply_alert_actions`.
import type { Queryable } from '../db/database.js';
import type { Logger } from '../logging/logger.js';
import { applyActions, type ApplyCounts } from './apply.js';
import { BUCKET_MS, settledBuckets, windowBuckets } from './buckets.js';
import { evaluateCycle, SOURCE_INTERVAL_SECONDS } from './evaluate.js';
import type { Lease } from './lease.js';
import { planActions, type Action } from './lifecycle.js';
import { attachRecommendations } from './recommendation-context.js';
import {
  readAlertStates,
  readMachines,
  readRules,
  readSamples,
} from './reader.js';
import { maxCarryMs } from './series.js';

export interface CycleResult {
  readonly status: 'evaluated' | 'not_leader';
  readonly machines: number;
  readonly observations: number;
  readonly breaches: number;
  readonly actions: number;
  readonly outcomes: ApplyCounts;
  readonly durationMs: number;
}

export interface CycleDeps {
  readonly db: Queryable;
  readonly lease: Lease;
  readonly logger: Logger;
  /** Sends the planned actions to the database. The default calls `app.apply_alert_actions` as the lease holder. */
  readonly apply?: (actions: readonly Action[]) => Promise<ApplyCounts>;
  /** Clock for the duration only; the evaluation time is the database's. */
  readonly monotonicMs?: () => number;
}

export async function runCycle(deps: CycleDeps): Promise<CycleResult> {
  const clock = deps.monotonicMs ?? (() => performance.now());
  const started = clock();
  const held = await deps.lease.acquire();
  if (!held) {
    return {
      status: 'not_leader',
      machines: 0,
      observations: 0,
      breaches: 0,
      actions: 0,
      outcomes: {},
      durationMs: clock() - started,
    };
  }

  const rules = await readRules(deps.db);
  const { dbNowMs, machines } = await readMachines(deps.db);
  const widest = Math.max(
    1,
    ...rules.map((r) =>
      Math.max(windowBuckets(r.windowSeconds), r.clearPoints),
    ),
  );
  const starts = settledBuckets(dbNowMs, widest);
  const carry = Math.max(
    ...Object.values(SOURCE_INTERVAL_SECONDS).map(maxCarryMs),
    BUCKET_MS,
  );
  const fromMs = (starts[0] ?? dbNowMs) - carry;
  // Nothing newer than the end of the newest settled bucket is read.
  const toMs = (starts[starts.length - 1] ?? dbNowMs) + BUCKET_MS;

  const samples = await readSamples(
    deps.db,
    machines.map((m) => m.ip),
    fromMs,
    toMs,
  );
  const inputs = machines.map((m) => ({
    ...m,
    samples: samples.get(m.ip) ?? new Map(),
  }));
  const observations = evaluateCycle(inputs, rules, starts);
  const alerts = await readAlertStates(deps.db);
  const planned = planActions(observations, rules, alerts);
  // Advice is secondary: if gathering it fails the alerts are still applied, without a recommendation.
  const actions = await attachRecommendations(deps.db, planned).catch(
    (error: unknown) => {
      deps.logger.warn(
        { error },
        'Recommendations could not be prepared; applying the alerts without them',
      );
      return planned;
    },
  );
  const apply =
    deps.apply ??
    ((list: readonly Action[]) =>
      applyActions(deps.db, deps.lease.holder, list));
  const outcomes = actions.length === 0 ? {} : await apply(actions);

  const breaches = observations.filter(
    (o) => o.decision.kind === 'breach',
  ).length;
  const durationMs = clock() - started;
  deps.logger.info(
    {
      machines: machines.length,
      rules: rules.length,
      observations: observations.length,
      breaches,
      actions: actions.length,
      outcomes,
      duration_ms: Math.round(durationMs),
    },
    'Evaluation cycle finished',
  );
  return {
    status: 'evaluated',
    machines: machines.length,
    observations: observations.length,
    breaches,
    actions: actions.length,
    outcomes,
    durationMs,
  };
}
