// The pure evaluation of one cycle (E9-4, decision V): rules + samples + heartbeats in, observations out. It reads no
// clock and touches no database, so every case is a plain unit test. Applying the observations to the alert tables
// (open, escalate, clear, cooldown) is E9-5; this foundation only decides what the data says.
import { windowBuckets } from './buckets.js';
import {
  averageBuckets,
  carryBuckets,
  decide,
  maxCarryMs,
  type Decision,
  type Sample,
} from './series.js';

export interface Rule {
  readonly ruleKey: string;
  readonly metric: string;
  readonly subjectKind: 'machine' | 'volume' | 'gpu';
  readonly warning: number | null;
  readonly critical: number | null;
  readonly windowSeconds: number;
  readonly clearPoints: number;
  readonly cooldownSeconds: number;
  readonly version: number;
}

/** Samples of one machine, by metric, then by subject (`''` for machine-wide metrics). */
export type MachineSamples = ReadonlyMap<
  string,
  ReadonlyMap<string, readonly Sample[]>
>;

export interface MachineInput {
  readonly ip: string;
  /** Seconds since the last heartbeat (database time), null when there has never been one. */
  readonly heartbeatAgeSeconds: number | null;
  readonly samples: MachineSamples;
}

/** Sampling interval of each metric's source, in seconds (the approved defaults of CLAUDE.md section 6). */
export const SOURCE_INTERVAL_SECONDS: Readonly<Record<string, number>> = {
  gpu_util_pct: 5,
  disk_used_pct: 30,
};
/** Metrics from the 2-second source: averaged inside the bucket, never carried forward. */
const FAST_METRICS = new Set(['cpu_pct', 'mem_used_pct']);

export interface Observation {
  readonly machineIp: string;
  readonly ruleKey: string;
  readonly ruleVersion: number;
  readonly subject: string;
  readonly decision: Decision;
  /** Start times (epoch ms) of the buckets in `evidence.buckets`, oldest first, aligned one to one. */
  readonly bucketStarts: readonly number[];
  /** The numbers behind the decision: the thresholds and the bucket values, newest last (null = missing). */
  readonly evidence: {
    readonly metric: string;
    readonly warning: number | null;
    readonly critical: number | null;
    readonly window_seconds: number;
    readonly buckets: readonly (number | null)[];
  };
}

/** Evaluates every threshold rule for one machine. The offline rule is handled by `evaluateOffline`. */
export function evaluateThresholdRules(
  machine: MachineInput,
  rules: readonly Rule[],
  bucketStarts: readonly number[],
): Observation[] {
  const out: Observation[] = [];
  for (const rule of rules) {
    if (rule.metric === 'heartbeat_age_s') continue;
    // A machine that is offline is not judged on stale data (decision V: threshold rules are frozen while offline).
    if (isOffline(machine, rules)) continue;
    const bySubject = machine.samples.get(rule.metric);
    if (bySubject === undefined) continue;
    const count = windowBuckets(rule.windowSeconds);
    const needed = Math.max(count, rule.clearPoints);
    const starts = bucketStarts.slice(-needed);
    for (const [subject, samples] of bySubject) {
      const values = FAST_METRICS.has(rule.metric)
        ? averageBuckets(samples, starts)
        : carryBuckets(
            samples,
            starts,
            maxCarryMs(SOURCE_INTERVAL_SECONDS[rule.metric] ?? 5),
          );
      out.push({
        machineIp: machine.ip,
        ruleKey: rule.ruleKey,
        ruleVersion: rule.version,
        subject,
        bucketStarts: starts,
        decision: decide(
          values,
          { warning: rule.warning, critical: rule.critical },
          count,
          rule.clearPoints,
        ),
        evidence: {
          metric: rule.metric,
          warning: rule.warning,
          critical: rule.critical,
          window_seconds: rule.windowSeconds,
          buckets: values,
        },
      });
    }
  }
  return out;
}

function offlineRule(rules: readonly Rule[]): Rule | undefined {
  return rules.find((rule) => rule.metric === 'heartbeat_age_s');
}

/** True when the offline rule exists and the heartbeat is older than its threshold. */
export function isOffline(
  machine: MachineInput,
  rules: readonly Rule[],
): boolean {
  const rule = offlineRule(rules);
  if (rule === undefined || rule.critical === null) return false;
  return (
    machine.heartbeatAgeSeconds !== null &&
    machine.heartbeatAgeSeconds >= rule.critical
  );
}

/**
 * The offline observation. Critical only. A machine that never sent a heartbeat has no observation (it is not
 * "gone offline", it never was online). While the age is below the threshold the decision is `clear`; the
 * two-cycle clear streak is applied by E9-5.
 */
export function evaluateOffline(
  machine: MachineInput,
  rules: readonly Rule[],
): Observation | null {
  const rule = offlineRule(rules);
  if (
    rule === undefined ||
    rule.critical === null ||
    machine.heartbeatAgeSeconds === null
  ) {
    return null;
  }
  const decision: Decision = isOffline(machine, rules)
    ? { kind: 'breach', severity: 'critical' }
    : { kind: 'clear' };
  return {
    machineIp: machine.ip,
    ruleKey: rule.ruleKey,
    ruleVersion: rule.version,
    subject: '',
    decision,
    bucketStarts: [],
    evidence: {
      metric: rule.metric,
      warning: null,
      critical: rule.critical,
      window_seconds: rule.windowSeconds,
      buckets: [machine.heartbeatAgeSeconds],
    },
  };
}

/** All observations of one cycle, machines in the order given. */
export function evaluateCycle(
  machines: readonly MachineInput[],
  rules: readonly Rule[],
  bucketStarts: readonly number[],
): Observation[] {
  const out: Observation[] = [];
  for (const machine of machines) {
    const offline = evaluateOffline(machine, rules);
    if (offline !== null) out.push(offline);
    out.push(...evaluateThresholdRules(machine, rules, bucketStarts));
  }
  return out;
}
