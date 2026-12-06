// Fake-time scenario harness (E9-13). It replays synthetic series through the real pure engine (evaluateCycle and
// planActions) one 15-second cycle at a time, and applies the actions to an in-memory model of
// `app.apply_alert_actions` (compare-and-set, cooldown, acknowledgement reset, offline streak). The model mirrors
// the SQL function, which has its own pgTAP tests; this harness is about the behavior over time.
import { settledBuckets, windowBuckets } from '../buckets.js';
import {
  evaluateCycle,
  type MachineInput,
  type MachineSamples,
  type Rule,
} from '../evaluate.js';
import {
  planActions,
  type Action,
  type AlertState,
  type Severity,
} from '../lifecycle.js';
import type { Sample } from '../series.js';

export const CYCLE_S = 15;

/** Value of a metric at second `t` since the start, or null when no sample exists then. */
export type SeriesFn = (t: number) => number | null;

export interface SimMachine {
  readonly ip: string;
  readonly cpu?: SeriesFn;
  readonly mem?: SeriesFn;
  readonly disk?: Readonly<Record<string, SeriesFn>>;
  readonly gpu?: Readonly<Record<string, SeriesFn>>;
  /** Whether the agent is up at second `t` (heartbeats and samples exist only then). Default: always. */
  readonly online?: (t: number) => boolean;
  /** Heartbeats only (samples keep arriving), to model a heartbeat that stops while data is replayed. Default: `online`. */
  readonly heartbeat?: (t: number) => boolean;
}

export interface SimAlert {
  id: number;
  machineIp: string;
  ruleKey: string;
  subject: string;
  severity: Severity;
  peak: Severity;
  status: 'open' | 'acknowledged' | 'cleared';
  openedAtMs: number;
  clearedAtMs: number | null;
  cooldownUntilMs: number | null;
  clearStreak: number;
  lastEvaluatedMs: number | null;
}

export interface SimEvent {
  readonly alertId: number;
  readonly atMs: number;
  readonly kind:
    | 'opened'
    | 'escalated'
    | 'deescalated'
    | 'acknowledged'
    | 'ack_reset'
    | 'cleared'
    | 'suppressed_rebreach';
}

const rank = (s: Severity): number => (s === 'critical' ? 2 : 1);

/** An in-memory model of the alert tables and `app.apply_alert_actions`. */
export class FakeAlertDb {
  readonly alerts: SimAlert[] = [];
  readonly events: SimEvent[] = [];
  readonly outcomes: Record<string, number> = {};
  private nextId = 1;

  private find(id: number): SimAlert | undefined {
    return this.alerts.find((a) => a.id === id);
  }

  states(nowMs: number): AlertState[] {
    const out: AlertState[] = [];
    const cooling = new Map<string, SimAlert>();
    for (const a of this.alerts) {
      if (a.status !== 'cleared') {
        out.push(this.toState(a, false));
      } else if (a.cooldownUntilMs !== null && a.cooldownUntilMs > nowMs) {
        const k = `${a.machineIp}|${a.ruleKey}|${a.subject}`;
        const prev = cooling.get(k);
        if (
          prev === undefined ||
          (a.clearedAtMs ?? 0) >= (prev.clearedAtMs ?? 0)
        )
          cooling.set(k, a);
      }
    }
    for (const a of cooling.values()) {
      out.push(
        this.toState(
          a,
          this.events.some(
            (e) => e.alertId === a.id && e.kind === 'suppressed_rebreach',
          ),
        ),
      );
    }
    return out;
  }

  private toState(a: SimAlert, suppressed: boolean): AlertState {
    return {
      id: a.id,
      machineIp: a.machineIp,
      ruleKey: a.ruleKey,
      subject: a.subject,
      severity: a.severity,
      status: a.status,
      peakSeverity: a.peak,
      clearStreak: a.clearStreak,
      suppressedNoted: suppressed,
    };
  }

  acknowledge(
    ip: string,
    ruleKey: string,
    subject: string,
    atMs: number,
  ): void {
    const a = this.alerts.find(
      (x) =>
        x.machineIp === ip &&
        x.ruleKey === ruleKey &&
        x.subject === subject &&
        x.status === 'open',
    );
    if (a === undefined) return;
    a.status = 'acknowledged';
    this.events.push({ alertId: a.id, atMs, kind: 'acknowledged' });
  }

  private count(outcome: string): string {
    this.outcomes[outcome] = (this.outcomes[outcome] ?? 0) + 1;
    return outcome;
  }

  private log(a: SimAlert, atMs: number, kind: SimEvent['kind']): void {
    this.events.push({ alertId: a.id, atMs, kind });
  }

  private clear(a: SimAlert, nowMs: number, cooldownSeconds: number): void {
    a.status = 'cleared';
    a.clearedAtMs = nowMs;
    a.cooldownUntilMs = nowMs + cooldownSeconds * 1000;
    a.clearStreak = 0;
    this.log(a, nowMs, 'cleared');
  }

  /** Mirrors app.apply_alert_actions. Returns one outcome per action. */
  apply(actions: readonly Action[], nowMs: number): string[] {
    return actions.map((action) => this.count(this.one(action, nowMs)));
  }

  private one(action: Action, nowMs: number): string {
    switch (action.kind) {
      case 'open': {
        const open = this.alerts.find(
          (a) =>
            a.machineIp === action.machine_ip &&
            a.ruleKey === action.rule_key &&
            a.subject === action.subject &&
            a.status !== 'cleared',
        );
        if (open !== undefined) return 'conflict';
        const cooled = this.alerts
          .filter(
            (a) =>
              a.machineIp === action.machine_ip &&
              a.ruleKey === action.rule_key &&
              a.subject === action.subject &&
              a.status === 'cleared' &&
              (a.cooldownUntilMs ?? 0) > nowMs,
          )
          .sort((x, y) => (y.clearedAtMs ?? 0) - (x.clearedAtMs ?? 0))[0];
        if (cooled !== undefined && rank(action.severity) <= rank(cooled.peak))
          return 'cooldown';
        const alert: SimAlert = {
          id: this.nextId++,
          machineIp: action.machine_ip,
          ruleKey: action.rule_key,
          subject: action.subject,
          severity: action.severity,
          peak: action.severity,
          status: 'open',
          openedAtMs: nowMs,
          clearedAtMs: null,
          cooldownUntilMs: null,
          clearStreak: 0,
          lastEvaluatedMs: null,
        };
        this.alerts.push(alert);
        this.log(alert, nowMs, 'opened');
        return 'ok';
      }
      case 'escalate':
      case 'deescalate': {
        const a = this.find(action.alert_id);
        if (
          a === undefined ||
          a.status === 'cleared' ||
          a.severity !== action.expected_severity
        )
          return 'stale';
        if (action.kind === 'escalate') {
          if (!(action.to_severity === 'critical' && a.severity === 'warning'))
            return 'invalid';
          if (a.status === 'acknowledged') {
            a.status = 'open';
            this.log(a, nowMs, 'ack_reset');
          }
          a.severity = action.to_severity;
          a.peak = 'critical';
          this.log(a, nowMs, 'escalated');
        } else {
          if (!(action.to_severity === 'warning' && a.severity === 'critical'))
            return 'invalid';
          a.severity = action.to_severity;
          this.log(a, nowMs, 'deescalated');
        }
        return 'ok';
      }
      case 'clear': {
        const a = this.find(action.alert_id);
        if (
          a === undefined ||
          a.status === 'cleared' ||
          a.severity !== action.expected_severity
        )
          return 'stale';
        this.clear(a, nowMs, action.cooldown_seconds);
        return 'ok';
      }
      case 'suppress': {
        const a = this.find(action.cleared_alert_id);
        if (
          a === undefined ||
          a.status !== 'cleared' ||
          (a.cooldownUntilMs ?? 0) <= nowMs ||
          this.events.some(
            (e) => e.alertId === a.id && e.kind === 'suppressed_rebreach',
          )
        ) {
          return 'noop';
        }
        this.log(a, nowMs, 'suppressed_rebreach');
        return 'ok';
      }
      case 'offline_tick': {
        const a = this.find(action.alert_id);
        if (a === undefined || a.status === 'cleared') return 'stale';
        if (!action.healthy) {
          a.clearStreak = 0;
          a.lastEvaluatedMs = nowMs;
          return 'ok';
        }
        if (a.lastEvaluatedMs !== null && nowMs - a.lastEvaluatedMs < 10_000)
          return 'noop';
        const streak = a.clearStreak + 1;
        if (streak >= action.clear_points)
          this.clear(a, nowMs, action.cooldown_seconds);
        else {
          a.clearStreak = streak;
          a.lastEvaluatedMs = nowMs;
        }
        return 'ok';
      }
    }
  }
}

function lay(
  fn: SeriesFn,
  cadenceS: number,
  fromS: number,
  toS: number,
  online: (t: number) => boolean,
  startMs: number,
): Sample[] {
  const out: Sample[] = [];
  const first = Math.ceil(Math.max(fromS, 0) / cadenceS) * cadenceS;
  for (let t = first; t < toS; t += cadenceS) {
    if (!online(t)) continue;
    const value = fn(t);
    if (value !== null) out.push({ at: startMs + t * 1000, value });
  }
  return out;
}

export interface SimOptions {
  readonly rules: readonly Rule[];
  readonly machines: readonly SimMachine[];
  /** Epoch ms of second 0 of the simulation. Multiples of 15 s keep the cycles on the bucket grid. */
  readonly startMs: number;
  /** First and last second to run (cycles at multiples of 15 s inside [fromS, toS]). */
  readonly fromS?: number;
  readonly toS: number;
  /** Number of evaluators planning against the same state each cycle (they plan first, then apply in turn). */
  readonly evaluators?: number;
  readonly db?: FakeAlertDb;
  /** Acknowledgements at a second: (ip, rule, subject). */
  readonly acks?: readonly {
    atS: number;
    ip: string;
    rule: string;
    subject?: string;
  }[];
}

export interface SimResult {
  readonly db: FakeAlertDb;
  readonly cycles: number;
}

/** Runs the cycles. The planner is the production one; nothing in it knows the clock is fake. */
export function simulate(options: SimOptions): SimResult {
  const db = options.db ?? new FakeAlertDb();
  const widest = Math.max(
    1,
    ...options.rules.map((r) =>
      Math.max(windowBuckets(r.windowSeconds), r.clearPoints),
    ),
  );
  const lookbackS = widest * CYCLE_S + 120;
  const ackAt = [...(options.acks ?? [])].sort((a, b) => a.atS - b.atS);
  let cycles = 0;
  for (let t = options.fromS ?? 0; t <= options.toS; t += CYCLE_S) {
    const nowMs = options.startMs + t * 1000;
    for (const ack of ackAt) {
      if (ack.atS > t - CYCLE_S && ack.atS <= t)
        db.acknowledge(
          ack.ip,
          ack.rule,
          ack.subject ?? '',
          options.startMs + ack.atS * 1000,
        );
    }
    const from = t - lookbackS;
    const inputs: MachineInput[] = options.machines.map((m) => {
      const online = m.online ?? (() => true);
      const beating = m.heartbeat ?? online;
      const samples = new Map<string, Map<string, Sample[]>>();
      const put = (metric: string, subject: string, list: Sample[]): void => {
        if (list.length === 0) return;
        const bySubject = samples.get(metric) ?? new Map<string, Sample[]>();
        bySubject.set(subject, list);
        samples.set(metric, bySubject);
      };
      if (m.cpu)
        put('cpu_pct', '', lay(m.cpu, 2, from, t, online, options.startMs));
      if (m.mem)
        put(
          'mem_used_pct',
          '',
          lay(m.mem, 2, from, t, online, options.startMs),
        );
      for (const [vol, fn] of Object.entries(m.disk ?? {}))
        put(
          'disk_used_pct',
          vol,
          lay(fn, 30, from, t, online, options.startMs),
        );
      for (const [idx, fn] of Object.entries(m.gpu ?? {}))
        put('gpu_util_pct', idx, lay(fn, 5, from, t, online, options.startMs));
      // Heartbeats every 15 s while the agent is up.
      let age: number | null = null;
      for (
        let hb = Math.floor(t / CYCLE_S) * CYCLE_S;
        hb >= Math.max(0, t - 7200);
        hb -= CYCLE_S
      ) {
        if (beating(hb)) {
          age = t - hb;
          break;
        }
      }
      return {
        ip: m.ip,
        heartbeatAgeSeconds: age,
        samples: samples as MachineSamples,
      };
    });
    const starts = settledBuckets(nowMs, widest);
    const observations = evaluateCycle(inputs, options.rules, starts);
    const states = db.states(nowMs);
    const plans = Array.from({ length: options.evaluators ?? 1 }, () =>
      planActions(observations, options.rules, states),
    );
    for (const plan of plans) db.apply(plan, nowMs);
    cycles += 1;
  }
  return { db, cycles };
}
