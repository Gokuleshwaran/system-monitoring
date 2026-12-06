// The alert lifecycle (E9-5, E9-9, E9-10; docs/analytics/design.md 3.3, 3.5, 3.6, 3.8): observations and the current
// alerts in, actions out. Pure: no clock, no database. The database function `app.apply_alert_actions` applies the
// actions compare-and-set, so a plan that went stale (an acknowledgement, a clear by another cycle) changes nothing.
import type { Observation, Rule } from './evaluate.js';
import { windowBuckets } from './buckets.js';

export type Severity = 'warning' | 'critical';

/** A non-cleared alert, or the most recent cleared alert whose cooldown is still running. */
export interface AlertState {
  readonly id: number;
  readonly machineIp: string;
  readonly ruleKey: string;
  readonly subject: string;
  readonly severity: Severity;
  readonly status: 'open' | 'acknowledged' | 'cleared';
  readonly peakSeverity: Severity;
  readonly clearStreak: number;
  /** For a cleared alert in cooldown: has a suppressed re-breach already been noted on it? */
  readonly suppressedNoted: boolean;
}

export type Evidence = Readonly<Record<string, unknown>>;

/** Advice attached to an `open` or `escalate` action; the database stores it as given (E9-11). */
export interface Recommendation {
  readonly title: string;
  readonly detail: string;
  readonly evidence: Evidence;
}

export type Action =
  | {
      readonly kind: 'open';
      readonly machine_ip: string;
      readonly rule_key: string;
      readonly subject: string;
      readonly severity: Severity;
      readonly rule_version: number;
      readonly evidence: Evidence;
      readonly recommendation?: Recommendation;
    }
  | {
      readonly kind: 'escalate' | 'deescalate';
      readonly alert_id: number;
      /** What the alert is about; used to gather the recommendation context. */
      readonly machine_ip: string;
      readonly rule_key: string;
      readonly subject: string;
      readonly recommendation?: Recommendation;
      readonly expected_severity: Severity;
      readonly to_severity: Severity;
      readonly evidence: Evidence;
    }
  | {
      readonly kind: 'clear';
      readonly alert_id: number;
      readonly expected_severity: Severity;
      readonly cooldown_seconds: number;
      readonly evidence: Evidence;
    }
  | {
      readonly kind: 'suppress';
      readonly cleared_alert_id: number;
      readonly severity: Severity;
      readonly evidence: Evidence;
    }
  | {
      readonly kind: 'offline_tick';
      readonly alert_id: number;
      readonly healthy: boolean;
      readonly clear_points: number;
      readonly cooldown_seconds: number;
      readonly evidence: Evidence;
    };

/** Offline clears after this many consecutive healthy cycles (design 3.6). */
export const OFFLINE_CLEAR_CYCLES = 2;

const rank = (severity: Severity): number => (severity === 'critical' ? 2 : 1);
const key = (ip: string, ruleKey: string, subject: string): string =>
  `${ip}|${ruleKey}|${subject}`;

/** What the alert's evidence carries: the thresholds and window that applied, and the numbers behind the decision. */
export function buildEvidence(
  obs: Observation,
  rule: Rule,
  extra: Evidence = {},
): Evidence {
  const count = windowBuckets(rule.windowSeconds);
  const values = obs.evidence.buckets;
  const windowValues = values.slice(-count);
  const present = windowValues.filter((v): v is number => v !== null);
  const starts = obs.bucketStarts.slice(-count);
  const first = starts[0];
  const last = starts[starts.length - 1];
  return {
    metric: rule.metric,
    subject: obs.subject,
    rule_version: rule.version,
    warning_threshold: rule.warning,
    critical_threshold: rule.critical,
    window_seconds: rule.windowSeconds,
    clear_points: rule.clearPoints,
    window_start: first === undefined ? null : new Date(first).toISOString(),
    window_end:
      last === undefined ? null : new Date(last + 15_000).toISOString(),
    buckets: windowValues.length,
    avg:
      present.length === 0
        ? null
        : present.reduce((a, b) => a + b, 0) / present.length,
    min: present.length === 0 ? null : Math.min(...present),
    max: present.length === 0 ? null : Math.max(...present),
    ...extra,
  };
}

/** The tail of the series that proves a clear or a de-escalation: the last `clearPoints` buckets, all present. */
function clearTail(obs: Observation, rule: Rule): number[] | null {
  const tail = obs.evidence.buckets.slice(-rule.clearPoints);
  if (tail.length < rule.clearPoints) return null;
  return tail.every((v): v is number => v !== null) ? tail : null;
}

/**
 * Plans one threshold observation (CPU, RAM, disk, GPU).
 *  - no alert: open at the sustained severity, unless a cleared alert's cooldown runs and the re-breach is not more
 *    severe than that alert's peak (then it is suppressed, noted once);
 *  - an open alert: escalate when a higher severity is sustained; otherwise, when the last `clearPoints` buckets are
 *    all below its own threshold, de-escalate to the lower level they still reach, or clear.
 */
export function planThreshold(
  obs: Observation,
  rule: Rule,
  alert: AlertState | undefined,
  cooling: AlertState | undefined,
): Action | null {
  const sustained =
    obs.decision.kind === 'breach' ? obs.decision.severity : null;

  if (alert === undefined) {
    if (sustained === null) return null;
    if (
      cooling !== undefined &&
      rank(sustained) <= rank(cooling.peakSeverity)
    ) {
      return cooling.suppressedNoted
        ? null
        : {
            kind: 'suppress',
            cleared_alert_id: cooling.id,
            severity: sustained,
            evidence: buildEvidence(obs, rule),
          };
    }
    return {
      kind: 'open',
      machine_ip: obs.machineIp,
      rule_key: obs.ruleKey,
      subject: obs.subject,
      severity: sustained,
      rule_version: rule.version,
      evidence: buildEvidence(obs, rule),
    };
  }

  if (sustained !== null && rank(sustained) > rank(alert.severity)) {
    return {
      kind: 'escalate',
      alert_id: alert.id,
      machine_ip: obs.machineIp,
      rule_key: obs.ruleKey,
      subject: obs.subject,
      expected_severity: alert.severity,
      to_severity: sustained,
      evidence: buildEvidence(obs, rule),
    };
  }

  const tail = clearTail(obs, rule);
  if (tail === null) return null; // missing data holds the state
  const lowest = rule.warning ?? rule.critical;
  const own =
    (alert.severity === 'critical' ? rule.critical : rule.warning) ?? lowest;
  if (own === null || lowest === null) return null;
  if (!tail.every((v) => v < own)) return null;
  if (
    alert.severity === 'critical' &&
    rule.warning !== null &&
    Math.min(...tail) >= rule.warning
  ) {
    return {
      kind: 'deescalate',
      alert_id: alert.id,
      machine_ip: obs.machineIp,
      rule_key: obs.ruleKey,
      subject: obs.subject,
      expected_severity: alert.severity,
      to_severity: 'warning',
      evidence: buildEvidence(obs, rule),
    };
  }
  return {
    kind: 'clear',
    alert_id: alert.id,
    expected_severity: alert.severity,
    cooldown_seconds: rule.cooldownSeconds,
    evidence: buildEvidence(obs, rule),
  };
}

/** Plans the offline observation (critical only; clears after two healthy cycles through the database counter). */
export function planOffline(
  obs: Observation,
  rule: Rule,
  alert: AlertState | undefined,
  cooling: AlertState | undefined,
): Action | null {
  const evidence = {
    metric: rule.metric,
    subject: '',
    rule_version: rule.version,
    critical_threshold: rule.critical,
    heartbeat_age_seconds: obs.evidence.buckets[0] ?? null,
  };
  if (obs.decision.kind === 'breach') {
    if (alert !== undefined) {
      // A new breach interrupts a clear streak; nothing to write when there is no streak.
      return alert.clearStreak === 0
        ? null
        : {
            kind: 'offline_tick',
            alert_id: alert.id,
            healthy: false,
            clear_points: OFFLINE_CLEAR_CYCLES,
            cooldown_seconds: rule.cooldownSeconds,
            evidence,
          };
    }
    if (cooling !== undefined) {
      return cooling.suppressedNoted
        ? null
        : {
            kind: 'suppress',
            cleared_alert_id: cooling.id,
            severity: 'critical',
            evidence,
          };
    }
    return {
      kind: 'open',
      machine_ip: obs.machineIp,
      rule_key: obs.ruleKey,
      subject: '',
      severity: 'critical',
      rule_version: rule.version,
      evidence,
    };
  }
  if (obs.decision.kind === 'clear' && alert !== undefined) {
    return {
      kind: 'offline_tick',
      alert_id: alert.id,
      healthy: true,
      clear_points: OFFLINE_CLEAR_CYCLES,
      cooldown_seconds: rule.cooldownSeconds,
      evidence,
    };
  }
  return null;
}

/**
 * Plans a whole cycle. `alerts` holds the non-cleared alerts and the cleared ones still in cooldown. A machine with
 * an open offline alert is frozen: its threshold alerts neither clear nor open until it is back (design 3.6).
 */
export function planActions(
  observations: readonly Observation[],
  rules: readonly Rule[],
  alerts: readonly AlertState[],
): Action[] {
  const ruleByKey = new Map(rules.map((r) => [r.ruleKey, r]));
  const open = new Map<string, AlertState>();
  const cooling = new Map<string, AlertState>();
  const offlineOpen = new Set<string>();
  for (const a of alerts) {
    const k = key(a.machineIp, a.ruleKey, a.subject);
    if (a.status === 'cleared') cooling.set(k, a);
    else {
      open.set(k, a);
      const rule = ruleByKey.get(a.ruleKey);
      if (rule?.metric === 'heartbeat_age_s') offlineOpen.add(a.machineIp);
    }
  }
  const actions: Action[] = [];
  for (const obs of observations) {
    const rule = ruleByKey.get(obs.ruleKey);
    if (rule === undefined) continue;
    const k = key(obs.machineIp, obs.ruleKey, obs.subject);
    const action =
      rule.metric === 'heartbeat_age_s'
        ? planOffline(obs, rule, open.get(k), cooling.get(k))
        : offlineOpen.has(obs.machineIp)
          ? null
          : planThreshold(obs, rule, open.get(k), cooling.get(k));
    if (action !== null) actions.push(action);
  }
  return actions;
}
