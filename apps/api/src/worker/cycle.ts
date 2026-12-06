// One evaluation cycle (E9-4): take the lease, read, evaluate, hand the observations on. The foundation stops at
// the observations: `apply` is the seam where E9-5 plugs in the single compare-and-set `apply_alert_actions`. Until
// then the default only counts them, so the worker is safe to run: it writes nothing but the lease.
import type { Queryable } from '../db/database.js';
import type { Logger } from '../logging/logger.js';
import { BUCKET_MS, settledBuckets, windowBuckets } from './buckets.js';
import {
  evaluateCycle,
  SOURCE_INTERVAL_SECONDS,
  type Observation,
} from './evaluate.js';
import type { Lease } from './lease.js';
import { readMachines, readRules, readSamples } from './reader.js';
import { maxCarryMs } from './series.js';

export interface CycleResult {
  readonly status: 'evaluated' | 'not_leader';
  readonly machines: number;
  readonly observations: number;
  readonly breaches: number;
  readonly durationMs: number;
}

export interface CycleDeps {
  readonly db: Queryable;
  readonly lease: Lease;
  readonly logger: Logger;
  /** Receives the observations of the cycle. E9-5 replaces the default (which does nothing). */
  readonly apply?: (observations: readonly Observation[]) => Promise<void>;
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
  await (deps.apply ?? (async () => undefined))(observations);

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
      duration_ms: Math.round(durationMs),
    },
    'Evaluation cycle finished',
  );
  return {
    status: 'evaluated',
    machines: machines.length,
    observations: observations.length,
    breaches,
    durationMs,
  };
}
