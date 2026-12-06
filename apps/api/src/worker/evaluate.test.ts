import { describe, expect, it } from 'vitest';
import {
  evaluateCycle,
  evaluateOffline,
  evaluateThresholdRules,
  isOffline,
  type MachineInput,
  type Rule,
} from './evaluate.js';

const cpu: Rule = {
  ruleKey: 'cpu_high',
  metric: 'cpu_pct',
  subjectKind: 'machine',
  warning: 85,
  critical: 95,
  windowSeconds: 30,
  clearPoints: 2,
  cooldownSeconds: 900,
  version: 3,
};
const disk: Rule = {
  ruleKey: 'disk_high',
  metric: 'disk_used_pct',
  subjectKind: 'volume',
  warning: 85,
  critical: 95,
  windowSeconds: 0,
  clearPoints: 2,
  cooldownSeconds: 900,
  version: 1,
};
const offline: Rule = {
  ruleKey: 'offline',
  metric: 'heartbeat_age_s',
  subjectKind: 'machine',
  warning: null,
  critical: 45,
  windowSeconds: 0,
  clearPoints: 2,
  cooldownSeconds: 900,
  version: 1,
};
const starts = [0, 15_000, 30_000];

function machine(over: Partial<MachineInput> = {}): MachineInput {
  return {
    ip: '10.0.0.5',
    heartbeatAgeSeconds: 5,
    samples: new Map(),
    ...over,
  };
}
const series = (metric: string, subject: string, values: [number, number][]) =>
  new Map([
    [
      metric,
      new Map([[subject, values.map(([at, value]) => ({ at, value }))]]),
    ],
  ]);

describe('threshold rules', () => {
  it('reports a sustained CPU breach with the rule version and evidence', () => {
    const m = machine({
      samples: series('cpu_pct', '', [
        [16_000, 99],
        [31_000, 99],
        [32_000, 97],
      ]),
    });
    const [o] = evaluateThresholdRules(m, [cpu], starts);
    expect(o?.decision).toEqual({ kind: 'breach', severity: 'critical' });
    expect(o?.ruleVersion).toBe(3);
    expect(o?.evidence.buckets).toEqual([99, 98]);
    expect(o?.subject).toBe('');
  });
  it('holds when the data is missing, never reading it as zero', () => {
    const m = machine({ samples: series('cpu_pct', '', [[31_000, 99]]) });
    expect(evaluateThresholdRules(m, [cpu], starts)[0]?.decision).toEqual({
      kind: 'hold',
    });
  });
  it('makes one observation per subject (two volumes, two alerts)', () => {
    const samples = new Map([
      [
        'disk_used_pct',
        new Map([
          ['C:', [{ at: 40_000, value: 97 }]],
          ['D:', [{ at: 40_000, value: 10 }]],
        ]),
      ],
    ]);
    const out = evaluateThresholdRules(machine({ samples }), [disk], starts);
    expect(out.map((o) => [o.subject, o.decision.kind])).toEqual([
      ['C:', 'breach'],
      ['D:', 'hold'],
    ]);
  });
  it('skips a metric the machine has no samples for', () => {
    expect(evaluateThresholdRules(machine(), [cpu], starts)).toEqual([]);
  });
  it('is frozen while the machine is offline', () => {
    const m = machine({
      heartbeatAgeSeconds: 120,
      samples: series('cpu_pct', '', [[31_000, 99]]),
    });
    expect(evaluateThresholdRules(m, [cpu, offline], starts)).toEqual([]);
  });
});

describe('offline rule', () => {
  it('breaches at critical when the heartbeat is older than the threshold', () => {
    expect(
      evaluateOffline(machine({ heartbeatAgeSeconds: 45 }), [offline])
        ?.decision,
    ).toEqual({ kind: 'breach', severity: 'critical' });
  });
  it('says clear below the threshold', () => {
    expect(
      evaluateOffline(machine({ heartbeatAgeSeconds: 44.9 }), [offline])
        ?.decision,
    ).toEqual({ kind: 'clear' });
  });
  it('makes no observation for a machine that never sent a heartbeat', () => {
    expect(
      evaluateOffline(machine({ heartbeatAgeSeconds: null }), [offline]),
    ).toBeNull();
    expect(isOffline(machine({ heartbeatAgeSeconds: null }), [offline])).toBe(
      false,
    );
  });
  it('makes no observation when the rule is disabled (absent)', () => {
    expect(evaluateOffline(machine(), [cpu])).toBeNull();
  });
});

describe('evaluateCycle', () => {
  it('evaluates every machine, offline first', () => {
    const a = machine({ ip: '10.0.0.1', heartbeatAgeSeconds: 100 });
    const b = machine({
      ip: '10.0.0.2',
      samples: series('cpu_pct', '', [[31_000, 99]]),
    });
    const out = evaluateCycle([a, b], [cpu, offline], starts);
    expect(out.map((o) => `${o.machineIp}:${o.ruleKey}`)).toEqual([
      '10.0.0.1:offline',
      '10.0.0.2:offline',
      '10.0.0.2:cpu_high',
    ]);
  });
  it('is deterministic for the same input', () => {
    const m = machine({ samples: series('cpu_pct', '', [[31_000, 99]]) });
    expect(evaluateCycle([m], [cpu], starts)).toEqual(
      evaluateCycle([m], [cpu], starts),
    );
  });
});
