// Detector scenarios (E9-6 CPU and RAM, E9-7 disk, E9-8 GPU, E9-9 offline): the real default rules, samples laid
// out on a fake clock, pure evaluation and lifecycle end to end. No database.
import { describe, expect, it } from 'vitest';
import { settledBuckets } from './buckets.js';
import { evaluateCycle, type MachineInput, type Rule } from './evaluate.js';
import { planActions, type AlertState } from './lifecycle.js';
import type { Sample } from './series.js';

const rules: Rule[] = [
  {
    ruleKey: 'cpu_high',
    metric: 'cpu_pct',
    subjectKind: 'machine',
    warning: 85,
    critical: 95,
    windowSeconds: 300,
    clearPoints: 5,
    cooldownSeconds: 900,
    version: 1,
  },
  {
    ruleKey: 'ram_high',
    metric: 'mem_used_pct',
    subjectKind: 'machine',
    warning: 85,
    critical: 95,
    windowSeconds: 300,
    clearPoints: 5,
    cooldownSeconds: 900,
    version: 1,
  },
  {
    ruleKey: 'disk_high',
    metric: 'disk_used_pct',
    subjectKind: 'volume',
    warning: 85,
    critical: 95,
    windowSeconds: 0,
    clearPoints: 5,
    cooldownSeconds: 900,
    version: 1,
  },
  {
    ruleKey: 'gpu_high',
    metric: 'gpu_util_pct',
    subjectKind: 'gpu',
    warning: 90,
    critical: null,
    windowSeconds: 300,
    clearPoints: 5,
    cooldownSeconds: 900,
    version: 1,
  },
  {
    ruleKey: 'offline',
    metric: 'heartbeat_age_s',
    subjectKind: 'machine',
    warning: null,
    critical: 45,
    windowSeconds: 0,
    clearPoints: 2,
    cooldownSeconds: 900,
    version: 1,
  },
];
const NOW = 1_700_000_000_000;
const starts = settledBuckets(NOW, 20);

/** One sample in the middle of each bucket; `null` leaves that bucket without data. */
function laid(values: (number | null)[]): Sample[] {
  const out: Sample[] = [];
  values.forEach((value, i) => {
    const start = starts[i];
    if (value !== null && start !== undefined)
      out.push({ at: start + 5_000, value });
  });
  return out;
}
const flat = (value: number): (number | null)[] =>
  Array.from({ length: 20 }, () => value);

function machine(
  samples: Record<string, Record<string, Sample[]>>,
  age: number | null = 5,
): MachineInput {
  return {
    ip: '10.0.0.5',
    heartbeatAgeSeconds: age,
    samples: new Map(
      Object.entries(samples).map(([metric, bySubject]) => [
        metric,
        new Map(Object.entries(bySubject)),
      ]),
    ),
  };
}
const run = (m: MachineInput, alerts: AlertState[] = []) =>
  planActions(evaluateCycle([m], rules, starts), rules, alerts);
const state = (over: Partial<AlertState>): AlertState => ({
  id: 1,
  machineIp: '10.0.0.5',
  ruleKey: 'cpu_high',
  subject: '',
  severity: 'warning',
  status: 'open',
  peakSeverity: 'warning',
  clearStreak: 0,
  suppressedNoted: false,
  ...over,
});

describe('E9-6 CPU and RAM', () => {
  it('opens a CPU warning after 5 sustained minutes at 90%', () => {
    expect(run(machine({ cpu_pct: { '': laid(flat(90)) } }))).toMatchObject([
      { kind: 'open', rule_key: 'cpu_high', severity: 'warning' },
    ]);
  });
  it('opens a RAM critical at 97%', () => {
    expect(
      run(machine({ mem_used_pct: { '': laid(flat(97)) } })),
    ).toMatchObject([
      { kind: 'open', rule_key: 'ram_high', severity: 'critical' },
    ]);
  });
  it('ignores a brief spike inside otherwise normal load', () => {
    const values = flat(40);
    values[10] = 99;
    expect(run(machine({ cpu_pct: { '': laid(values) } }))).toEqual([]);
  });
  it('ignores 4 minutes of load (the window is not full)', () => {
    const values = flat(90);
    for (let i = 0; i < 4; i += 1) values[i] = 40;
    expect(run(machine({ cpu_pct: { '': laid(values) } }))).toEqual([]);
  });
  it('does not open across a gap in the data and never reads the gap as zero', () => {
    const values = flat(90);
    values[8] = null;
    values[9] = null;
    expect(run(machine({ cpu_pct: { '': laid(values) } }))).toEqual([]);
  });
  it('keeps an open alert through a gap and clears it after 5 buckets with data below the threshold', () => {
    const open = [state({})];
    const gap = flat(40);
    for (let i = 15; i < 20; i += 1) gap[i] = null;
    expect(run(machine({ cpu_pct: { '': laid(gap) } }), open)).toEqual([]);
    expect(
      run(machine({ cpu_pct: { '': laid(flat(40)) } }), open),
    ).toMatchObject([{ kind: 'clear', cooldown_seconds: 900 }]);
  });
  it('carries the thresholds, window and numbers in the evidence', () => {
    const [action] = run(machine({ cpu_pct: { '': laid(flat(90)) } }));
    expect(action).toMatchObject({
      evidence: {
        warning_threshold: 85,
        critical_threshold: 95,
        window_seconds: 300,
        buckets: 20,
        min: 90,
        max: 90,
        avg: 90,
      },
    });
  });
});

describe('E9-7 disk, per volume', () => {
  it('opens a critical for the full volume only', () => {
    const out = run(
      machine({
        disk_used_pct: { 'C:': laid(flat(96)), 'D:': laid(flat(50)) },
      }),
    );
    expect(out).toMatchObject([
      {
        kind: 'open',
        rule_key: 'disk_high',
        subject: 'C:',
        severity: 'critical',
      },
    ]);
  });
  it('opens two alerts for two full volumes', () => {
    const out = run(
      machine({
        disk_used_pct: { '/': laid(flat(88)), '/data': laid(flat(97)) },
      }),
    );
    expect(out.map((a) => (a as { subject: string }).subject).sort()).toEqual([
      '/',
      '/data',
    ]);
  });
  it('needs no sustained window: one carried 30-second sample is enough', () => {
    const lone: Sample[] = [{ at: (starts[19] ?? 0) + 2_000, value: 97 }];
    expect(run(machine({ disk_used_pct: { 'C:': lone } }))).toMatchObject([
      { kind: 'open', severity: 'critical' },
    ]);
  });
  it('holds an open alert for a volume that stopped reporting', () => {
    expect(
      run(machine({}), [
        state({
          ruleKey: 'disk_high',
          subject: 'E:',
          severity: 'critical',
          peakSeverity: 'critical',
        }),
      ]),
    ).toEqual([]);
  });
  it('clears a volume alert after 5 buckets below the threshold', () => {
    const out = run(machine({ disk_used_pct: { 'C:': laid(flat(60)) } }), [
      state({
        ruleKey: 'disk_high',
        subject: 'C:',
        severity: 'critical',
        peakSeverity: 'critical',
      }),
    ]);
    expect(out).toMatchObject([{ kind: 'clear' }]);
  });
});

describe('E9-8 GPU, per index', () => {
  it('opens a warning for the busy GPU, with its index as the subject', () => {
    const out = run(
      machine({ gpu_util_pct: { '0': laid(flat(97)), '1': laid(flat(20)) } }),
    );
    expect(out).toMatchObject([
      { kind: 'open', rule_key: 'gpu_high', subject: '0', severity: 'warning' },
    ]);
  });
  it('never goes critical: the rule has no critical level', () => {
    const [a] = run(machine({ gpu_util_pct: { '0': laid(flat(100)) } }));
    expect(a).toMatchObject({ severity: 'warning' });
  });
  it('skips a machine without a supported GPU without error', () => {
    expect(run(machine({ cpu_pct: { '': laid(flat(10)) } }))).toEqual([]);
  });
});

describe('E9-9 offline', () => {
  it('opens a critical alert when the heartbeat is 45 seconds old', () => {
    expect(run(machine({}, 45))).toMatchObject([
      { kind: 'open', rule_key: 'offline', severity: 'critical' },
    ]);
    expect(run(machine({}, 44))).toEqual([]);
  });
  it('does not alert a machine that never sent a heartbeat', () => {
    expect(run(machine({}, null))).toEqual([]);
  });
  it('counts a healthy cycle toward clearing; the database clears at two', () => {
    const offline = state({
      ruleKey: 'offline',
      severity: 'critical',
      peakSeverity: 'critical',
    });
    expect(run(machine({}, 5), [offline])).toMatchObject([
      { kind: 'offline_tick', healthy: true, clear_points: 2 },
    ]);
  });
  it('is not newly opened and not auto-cleared for threshold rules while the machine is offline', () => {
    const cpuAlert = state({});
    const out = run(machine({ cpu_pct: { '': laid(flat(40)) } }, 120), [
      cpuAlert,
    ]);
    expect(out.map((a) => a.kind)).toEqual(['open']); // only the offline alert; the CPU alert is neither cleared...
    expect(out[0]).toMatchObject({ rule_key: 'offline' });
    const noCpuAlert = run(machine({ cpu_pct: { '': laid(flat(99)) } }, 120));
    expect(noCpuAlert.map((a) => (a as { rule_key: string }).rule_key)).toEqual(
      ['offline'],
    ); // ...nor a new one opened
  });
  it('keeps the threshold rules frozen until the offline alert has cleared', () => {
    const offline = state({
      id: 2,
      ruleKey: 'offline',
      severity: 'critical',
      peakSeverity: 'critical',
      clearStreak: 1,
    });
    const out = run(machine({ cpu_pct: { '': laid(flat(40)) } }, 5), [
      state({}),
      offline,
    ]);
    expect(out.map((a) => a.kind)).toEqual(['offline_tick']);
  });
});
