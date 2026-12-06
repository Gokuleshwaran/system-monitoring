import { describe, expect, it } from 'vitest';
import { decide } from './series.js';
import type { Observation, Rule } from './evaluate.js';
import {
  buildEvidence,
  planActions,
  planOffline,
  planThreshold,
  type AlertState,
} from './lifecycle.js';

const cpu: Rule = {
  ruleKey: 'cpu_high',
  metric: 'cpu_pct',
  subjectKind: 'machine',
  warning: 85,
  critical: 95,
  windowSeconds: 60, // 4 buckets
  clearPoints: 3,
  cooldownSeconds: 900,
  version: 2,
};
const gpu: Rule = {
  ...cpu,
  ruleKey: 'gpu_high',
  metric: 'gpu_util_pct',
  warning: 90,
  critical: null,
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

function obs(
  rule: Rule,
  values: (number | null)[],
  subject = '',
  ip = '10.0.0.5',
): Observation {
  const starts = values.map((_, i) => 1_000_000 + i * 15_000);
  const windowCount = Math.max(1, Math.ceil(rule.windowSeconds / 15));
  return {
    machineIp: ip,
    ruleKey: rule.ruleKey,
    ruleVersion: rule.version,
    subject,
    bucketStarts: starts,
    decision: decide(
      values,
      { warning: rule.warning, critical: rule.critical },
      windowCount,
      rule.clearPoints,
    ),
    evidence: {
      metric: rule.metric,
      warning: rule.warning,
      critical: rule.critical,
      window_seconds: rule.windowSeconds,
      buckets: values,
    },
  };
}

function alert(over: Partial<AlertState> = {}): AlertState {
  return {
    id: 7,
    machineIp: '10.0.0.5',
    ruleKey: 'cpu_high',
    subject: '',
    severity: 'warning',
    status: 'open',
    peakSeverity: 'warning',
    clearStreak: 0,
    suppressedNoted: false,
    ...over,
  };
}

describe('opening', () => {
  it('opens at the sustained severity with the rule version and the window in the evidence', () => {
    const action = planThreshold(
      obs(cpu, [90, 91, 92, 93]),
      cpu,
      undefined,
      undefined,
    );
    expect(action).toMatchObject({
      kind: 'open',
      severity: 'warning',
      rule_key: 'cpu_high',
      subject: '',
      rule_version: 2,
    });
    const evidence = (action as { evidence: Record<string, unknown> }).evidence;
    expect(evidence).toMatchObject({
      warning_threshold: 85,
      critical_threshold: 95,
      window_seconds: 60,
      buckets: 4,
      min: 90,
      max: 93,
      avg: 91.5,
    });
    expect(typeof evidence['window_start']).toBe('string');
  });
  it('opens straight at critical when all buckets reach it', () => {
    expect(
      planThreshold(obs(cpu, [96, 97, 98, 99]), cpu, undefined, undefined),
    ).toMatchObject({ kind: 'open', severity: 'critical' });
  });
  it('does not open for a run shorter than the window or one that dips below', () => {
    expect(
      planThreshold(obs(cpu, [90, 90, 90]), cpu, undefined, undefined),
    ).toBeNull();
    expect(
      planThreshold(obs(cpu, [90, 70, 90, 90]), cpu, undefined, undefined),
    ).toBeNull();
  });
  it('does not open on missing buckets, and never treats them as zero', () => {
    expect(
      planThreshold(obs(cpu, [90, null, 90, 90]), cpu, undefined, undefined),
    ).toBeNull();
  });
  it('opens a per-subject alert (a volume) with that subject', () => {
    const disk: Rule = {
      ...cpu,
      ruleKey: 'disk_high',
      metric: 'disk_used_pct',
      windowSeconds: 0,
    };
    expect(
      planThreshold(obs(disk, [96], 'C:'), disk, undefined, undefined),
    ).toMatchObject({ kind: 'open', subject: 'C:', severity: 'critical' });
  });
  it('opens a GPU warning for a rule that has no critical level', () => {
    expect(
      planThreshold(obs(gpu, [99, 99, 99, 99], '0'), gpu, undefined, undefined),
    ).toMatchObject({ kind: 'open', severity: 'warning', subject: '0' });
  });
});

describe('severity inside one alert', () => {
  it('escalates at once when a higher severity is sustained', () => {
    expect(
      planThreshold(obs(cpu, [96, 97, 98, 99]), cpu, alert(), undefined),
    ).toMatchObject({
      kind: 'escalate',
      alert_id: 7,
      expected_severity: 'warning',
      to_severity: 'critical',
    });
  });
  it('escalates an acknowledged alert too (the database resets the acknowledgement)', () => {
    expect(
      planThreshold(
        obs(cpu, [96, 97, 98, 99]),
        cpu,
        alert({ status: 'acknowledged' }),
        undefined,
      )?.kind,
    ).toBe('escalate');
  });
  it('de-escalates after clearPoints buckets below critical but still at warning', () => {
    expect(
      planThreshold(
        obs(cpu, [99, 99, 90, 91, 92]),
        cpu,
        alert({ severity: 'critical', peakSeverity: 'critical' }),
        undefined,
      ),
    ).toMatchObject({
      kind: 'deescalate',
      to_severity: 'warning',
      expected_severity: 'critical',
    });
  });
  it('clears a critical alert when the tail is below the lowest threshold', () => {
    expect(
      planThreshold(
        obs(cpu, [99, 99, 50, 55, 60]),
        cpu,
        alert({ severity: 'critical', peakSeverity: 'critical' }),
        undefined,
      ),
    ).toMatchObject({ kind: 'clear', cooldown_seconds: 900 });
  });
  it('clears a warning alert after clearPoints buckets below the threshold', () => {
    expect(
      planThreshold(obs(cpu, [90, 90, 50, 55, 60]), cpu, alert(), undefined),
    ).toMatchObject({ kind: 'clear' });
  });
  it('does nothing for a single dip (not clearPoints in a row)', () => {
    expect(
      planThreshold(obs(cpu, [90, 90, 90, 80, 90]), cpu, alert(), undefined),
    ).toBeNull();
    expect(
      planThreshold(obs(cpu, [90, 90, 50, 90, 50]), cpu, alert(), undefined),
    ).toBeNull();
  });
  it('holds the state on missing buckets: nothing clears and nothing escalates', () => {
    expect(
      planThreshold(
        obs(cpu, [90, null, null, null, null]),
        cpu,
        alert(),
        undefined,
      ),
    ).toBeNull();
    expect(
      planThreshold(obs(cpu, [50, 50, null, 50, 50]), cpu, alert(), undefined),
    ).toBeNull();
  });
  it('does nothing while the value stays at the alert level', () => {
    expect(
      planThreshold(obs(cpu, [90, 90, 90, 90, 90]), cpu, alert(), undefined),
    ).toBeNull();
  });
  it('does not de-escalate a warning-only rule: it clears', () => {
    expect(
      planThreshold(
        obs(gpu, [99, 99, 50, 50, 50]),
        gpu,
        alert({ ruleKey: 'gpu_high' }),
        undefined,
      ),
    ).toMatchObject({ kind: 'clear' });
  });
});

describe('cooldown', () => {
  const cleared = alert({ id: 3, status: 'cleared', peakSeverity: 'critical' });
  it('suppresses a re-breach inside the cooldown and notes it once', () => {
    expect(
      planThreshold(obs(cpu, [90, 90, 90, 90]), cpu, undefined, cleared),
    ).toMatchObject({
      kind: 'suppress',
      cleared_alert_id: 3,
      severity: 'warning',
    });
    expect(
      planThreshold(obs(cpu, [90, 90, 90, 90]), cpu, undefined, {
        ...cleared,
        suppressedNoted: true,
      }),
    ).toBeNull();
  });
  it('lets a re-breach more severe than the cleared alert peak open at once', () => {
    const warningOnly = alert({
      id: 4,
      status: 'cleared',
      peakSeverity: 'warning',
    });
    expect(
      planThreshold(obs(cpu, [96, 96, 96, 96]), cpu, undefined, warningOnly),
    ).toMatchObject({ kind: 'open', severity: 'critical' });
  });
  it('suppresses a critical re-breach when the cleared alert already peaked at critical', () => {
    expect(
      planThreshold(obs(cpu, [96, 96, 96, 96]), cpu, undefined, cleared)?.kind,
    ).toBe('suppress');
  });
  it('does nothing when there is no breach during a cooldown', () => {
    expect(
      planThreshold(obs(cpu, [10, 10, 10, 10]), cpu, undefined, cleared),
    ).toBeNull();
  });
});

describe('offline', () => {
  const breach = (): Observation => ({
    machineIp: '10.0.0.5',
    ruleKey: 'offline',
    ruleVersion: 1,
    subject: '',
    bucketStarts: [],
    decision: { kind: 'breach', severity: 'critical' },
    evidence: {
      metric: 'heartbeat_age_s',
      warning: null,
      critical: 45,
      window_seconds: 0,
      buckets: [120],
    },
  });
  const healthy = (): Observation => ({
    ...breach(),
    decision: { kind: 'clear' },
    evidence: { ...breach().evidence, buckets: [3] },
  });
  const open = alert({
    ruleKey: 'offline',
    severity: 'critical',
    peakSeverity: 'critical',
  });

  it('opens a critical alert with the heartbeat age', () => {
    expect(planOffline(breach(), offline, undefined, undefined)).toMatchObject({
      kind: 'open',
      severity: 'critical',
      subject: '',
      evidence: { heartbeat_age_seconds: 120 },
    });
  });
  it('does nothing while the alert stays open and there is no streak', () => {
    expect(planOffline(breach(), offline, open, undefined)).toBeNull();
  });
  it('resets a clear streak when the machine goes quiet again', () => {
    expect(
      planOffline(breach(), offline, { ...open, clearStreak: 1 }, undefined),
    ).toMatchObject({ kind: 'offline_tick', healthy: false });
  });
  it('ticks healthy for an open alert; the database clears it at two', () => {
    expect(planOffline(healthy(), offline, open, undefined)).toMatchObject({
      kind: 'offline_tick',
      healthy: true,
      clear_points: 2,
      cooldown_seconds: 900,
    });
  });
  it('plans nothing for a healthy machine without an alert', () => {
    expect(planOffline(healthy(), offline, undefined, undefined)).toBeNull();
  });
  it('suppresses a re-breach inside the offline cooldown, once', () => {
    const cleared = alert({
      id: 9,
      ruleKey: 'offline',
      status: 'cleared',
      severity: 'critical',
      peakSeverity: 'critical',
    });
    expect(planOffline(breach(), offline, undefined, cleared)).toMatchObject({
      kind: 'suppress',
      cleared_alert_id: 9,
    });
    expect(
      planOffline(breach(), offline, undefined, {
        ...cleared,
        suppressedNoted: true,
      }),
    ).toBeNull();
  });
});

describe('planActions', () => {
  it('freezes the threshold rules of a machine with an open offline alert', () => {
    const alerts = [
      alert({
        id: 1,
        ruleKey: 'offline',
        severity: 'critical',
        peakSeverity: 'critical',
      }),
      alert({ id: 2 }),
    ];
    const out = planActions(
      [obs(cpu, [50, 50, 50, 50, 50])],
      [cpu, offline],
      alerts,
    );
    expect(out).toEqual([]);
  });
  it('does not freeze other machines', () => {
    const alerts = [
      alert({
        id: 1,
        ruleKey: 'offline',
        severity: 'critical',
        peakSeverity: 'critical',
        machineIp: '10.0.0.9',
      }),
    ];
    expect(
      planActions([obs(cpu, [90, 90, 90, 90])], [cpu, offline], alerts)[0]
        ?.kind,
    ).toBe('open');
  });
  it('keys alerts by machine, rule and subject: two volumes are two alerts', () => {
    const disk: Rule = {
      ...cpu,
      ruleKey: 'disk_high',
      metric: 'disk_used_pct',
      windowSeconds: 0,
    };
    const out = planActions(
      [obs(disk, [96], 'C:'), obs(disk, [96], 'D:')],
      [disk],
      [
        alert({
          ruleKey: 'disk_high',
          subject: 'C:',
          severity: 'critical',
          peakSeverity: 'critical',
        }),
      ],
    );
    expect(out.map((a) => a.kind)).toEqual(['open']);
    expect(out[0]).toMatchObject({ subject: 'D:' });
  });
  it('ignores an observation of an unknown or disabled rule', () => {
    expect(planActions([obs(cpu, [90, 90, 90, 90])], [], [])).toEqual([]);
  });
  it('is deterministic', () => {
    const o = [obs(cpu, [96, 97, 98, 99])];
    expect(planActions(o, [cpu], [alert()])).toEqual(
      planActions(o, [cpu], [alert()]),
    );
  });
});

describe('evidence', () => {
  it('carries no secrets and only metric numbers', () => {
    const e = buildEvidence(obs(cpu, [90, 91, 92, 93]), cpu);
    expect(Object.keys(e).sort()).toEqual(
      [
        'avg',
        'buckets',
        'clear_points',
        'critical_threshold',
        'max',
        'metric',
        'min',
        'rule_version',
        'subject',
        'warning_threshold',
        'window_end',
        'window_seconds',
        'window_start',
      ].sort(),
    );
  });
  it('has null statistics when every bucket is missing', () => {
    expect(
      buildEvidence(obs(cpu, [null, null, null, null]), cpu),
    ).toMatchObject({ avg: null, min: null, max: null });
  });
});
