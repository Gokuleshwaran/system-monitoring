// Replayable scenarios (E9-13): synthetic series through the real engine on a fake clock, one 15-second cycle at a
// time. Times are seconds since the start; with 20-bucket windows an alert opens 315 seconds after a sustained
// breach starts (the window must fill, and the newest bucket ended 15 seconds ago).
import { describe, expect, it } from 'vitest';
import type { Rule } from './evaluate.js';
import {
  FakeAlertDb,
  simulate,
  type SeriesFn,
  type SimEvent,
} from './testing/harness.js';

const START = 1_700_000_010_000; // a multiple of 15 s
const at = (s: number): number => START + s * 1000;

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
const IP = '10.0.0.5';

/** A step function: the value of the first segment whose end is after t. */
const steps =
  (...segments: [until: number, value: number | null][]): SeriesFn =>
  (t) => {
    for (const [until, value] of segments) if (t < until) return value;
    return segments[segments.length - 1]?.[1] ?? null;
  };

const kinds = (db: FakeAlertDb, alertId: number): SimEvent['kind'][] =>
  db.events.filter((e) => e.alertId === alertId).map((e) => e.kind);
const when = (
  db: FakeAlertDb,
  kind: SimEvent['kind'],
  alertId = 1,
): number | undefined =>
  db.events.find((e) => e.alertId === alertId && e.kind === kind)?.atMs;

describe('sustained breach', () => {
  it('opens once the 5-minute window is full, and only once', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 3600,
      machines: [{ ip: IP, cpu: steps([300, 40], [Infinity, 90]) }],
    });
    expect(db.alerts).toHaveLength(1);
    expect(when(db, 'opened')).toBe(at(615));
    expect(db.alerts[0]).toMatchObject({ severity: 'warning', status: 'open' });
    expect(db.outcomes).toEqual({ ok: 1 });
  });
  it('opens straight at critical for 97%', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 600,
      machines: [{ ip: IP, cpu: steps([Infinity, 97]) }],
    });
    expect(db.alerts[0]).toMatchObject({ severity: 'critical' });
    expect(when(db, 'opened')).toBe(at(315));
  });
});

describe('spikes and flapping', () => {
  it('ignores a 30-second spike in an hour of normal load', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 3600,
      machines: [
        { ip: IP, cpu: steps([1800, 40], [1830, 99], [Infinity, 40]) },
      ],
    });
    expect(db.alerts).toEqual([]);
  });
  it('ignores a series that flaps around the threshold every minute', () => {
    const flap: SeriesFn = (t) => (Math.floor(t / 60) % 2 === 0 ? 80 : 90);
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 3600,
      machines: [{ ip: IP, cpu: flap }],
    });
    expect(db.alerts).toEqual([]);
  });
  it('keeps one open alert through a 30-second dip: fewer than 5 buckets is not a clear', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1800,
      machines: [{ ip: IP, cpu: steps([900, 90], [930, 80], [Infinity, 90]) }],
    });
    expect(db.alerts).toHaveLength(1);
    expect(kinds(db, 1)).toEqual(['opened']);
  });
});

describe('gaps in the data', () => {
  it('holds an open alert through a 3-minute gap and never reads it as zero', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1500,
      machines: [
        { ip: IP, cpu: steps([600, 90], [780, null], [Infinity, 90]) },
      ],
    });
    expect(db.alerts).toHaveLength(1);
    expect(kinds(db, 1)).toEqual(['opened']);
  });
  it('waits for a full window of data after a gap before opening', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 900,
      machines: [
        { ip: IP, cpu: steps([100, 90], [160, null], [Infinity, 90]) },
      ],
    });
    expect(when(db, 'opened')).toBe(at(465));
  });
});

describe('escalation, acknowledgement, de-escalation and clear', () => {
  const cpu = steps([600, 90], [1500, 97], [2100, 90], [Infinity, 40]);
  it('follows the whole life of one alert in order', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 2400,
      machines: [{ ip: IP, cpu }],
      acks: [{ atS: 700, ip: IP, rule: 'cpu_high' }],
    });
    expect(db.alerts).toHaveLength(1);
    expect(kinds(db, 1)).toEqual([
      'opened',
      'acknowledged',
      'ack_reset',
      'escalated',
      'deescalated',
      'cleared',
    ]);
    expect(when(db, 'opened')).toBe(at(315));
    expect(when(db, 'escalated')).toBe(at(915));
    expect(when(db, 'deescalated')).toBe(at(1590));
    expect(when(db, 'cleared')).toBe(at(2190));
  });
  it('resets the acknowledgement on escalation', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1000,
      machines: [{ ip: IP, cpu }],
      acks: [{ atS: 700, ip: IP, rule: 'cpu_high' }],
    });
    expect(db.alerts[0]).toMatchObject({
      status: 'open',
      severity: 'critical',
      peak: 'critical',
    });
  });
  it('leaves an acknowledgement alone on de-escalation', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1700,
      machines: [{ ip: IP, cpu }],
      acks: [{ atS: 1550, ip: IP, rule: 'cpu_high' }],
    });
    expect(db.alerts[0]).toMatchObject({
      status: 'acknowledged',
      severity: 'warning',
    });
  });
});

describe('cooldown', () => {
  const cpu = steps([600, 90], [1200, 40], [Infinity, 90]);
  it('suppresses a re-breach inside the cooldown (noted once) and opens a new alert when it ends', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 3000,
      machines: [{ ip: IP, cpu }],
    });
    expect(db.alerts).toHaveLength(2);
    expect(when(db, 'cleared')).toBe(at(690));
    expect(
      kinds(db, 1).filter((k) => k === 'suppressed_rebreach'),
    ).toHaveLength(1);
    expect(when(db, 'suppressed_rebreach')).toBe(at(1515));
    expect(when(db, 'opened', 2)).toBe(at(1590));
  });
  it('lets a critical re-breach through when the cleared alert only reached warning', () => {
    const rebreach = steps([600, 90], [1200, 40], [Infinity, 98]);
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1600,
      machines: [{ ip: IP, cpu: rebreach }],
    });
    expect(db.alerts).toHaveLength(2);
    expect(db.alerts[1]).toMatchObject({ severity: 'critical' });
    expect(when(db, 'opened', 2)).toBe(at(1515));
  });
});

describe('restart and two evaluators', () => {
  it('a restart in the middle of an alert continues it: no duplicate and no lost alert', () => {
    const machines = [{ ip: IP, cpu: steps([Infinity, 90]) }];
    const first = simulate({ rules, startMs: START, toS: 900, machines });
    const second = simulate({
      rules,
      startMs: START,
      fromS: 915,
      toS: 1800,
      machines,
      db: first.db,
    });
    expect(second.db.alerts).toHaveLength(1);
    expect(second.db.outcomes).toEqual({ ok: 1 });
  });
  it('two evaluators produce one alert: the loser conflicts', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 700,
      evaluators: 2,
      machines: [{ ip: IP, cpu: steps([Infinity, 90]) }],
    });
    expect(db.alerts).toHaveLength(1);
    expect(db.events.filter((e) => e.kind === 'opened')).toHaveLength(1);
    expect(db.outcomes['conflict']).toBeGreaterThanOrEqual(1);
  });
  it('two evaluators escalate once: the loser is stale', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1200,
      evaluators: 2,
      machines: [{ ip: IP, cpu: steps([600, 90], [Infinity, 97]) }],
    });
    expect(db.events.filter((e) => e.kind === 'escalated')).toHaveLength(1);
    expect(db.outcomes['stale']).toBeGreaterThanOrEqual(1);
  });
});

describe('offline and recovery', () => {
  const online = (t: number): boolean => t < 600 || t >= 1200;
  it('opens an offline alert after 45 seconds of silence and clears it after two healthy cycles', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1300,
      machines: [{ ip: IP, cpu: steps([Infinity, 40]), online }],
    });
    const offline = db.alerts.find((a) => a.ruleKey === 'offline');
    expect(offline).toBeDefined();
    const id = offline?.id ?? 0;
    expect(when(db, 'opened', id)).toBe(at(630));
    expect(when(db, 'cleared', id)).toBe(at(1215));
  });
  it('does not clear a threshold alert while the machine is offline, and clears it after recovery', () => {
    const recovering = [
      { ip: IP, cpu: steps([1200, 99], [Infinity, 40]), online },
    ];
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1400,
      machines: recovering,
    });
    const cpu = db.alerts.find((a) => a.ruleKey === 'cpu_high');
    expect(cpu).toBeDefined();
    const id = cpu?.id ?? 0;
    expect(when(db, 'opened', id)).toBe(at(315));
    expect(when(db, 'cleared', id)).toBe(at(1290));
  });
  it('does not open a threshold alert while the heartbeat has stopped, even though data is still arriving', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 1190,
      machines: [
        { ip: IP, cpu: steps([Infinity, 99]), heartbeat: (t) => t < 100 },
      ],
    });
    expect(db.alerts.filter((a) => a.ruleKey === 'cpu_high')).toEqual([]);
    expect(db.alerts.filter((a) => a.ruleKey === 'offline')).toHaveLength(1);
  });
  it('never alerts a machine that has not sent a heartbeat', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 600,
      machines: [{ ip: IP, online: () => false }],
    });
    expect(db.alerts).toEqual([]);
  });
  it('keeps the offline alert and the others per machine', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 900,
      machines: [{ ip: IP, online: (t) => t < 100 }, { ip: '10.0.0.6' }],
    });
    expect(db.alerts.map((a) => `${a.machineIp}:${a.ruleKey}`)).toEqual([
      `${IP}:offline`,
    ]);
  });
});

describe('per volume and per GPU', () => {
  it('opens one alert per full volume and one per busy GPU', () => {
    const { db } = simulate({
      rules,
      startMs: START,
      toS: 700,
      machines: [
        {
          ip: IP,
          disk: {
            'C:': steps([Infinity, 97]),
            'D:': steps([Infinity, 50]),
            '/data': steps([Infinity, 88]),
          },
          gpu: { '0': steps([Infinity, 97]), '1': steps([Infinity, 20]) },
        },
      ],
    });
    expect(
      db.alerts.map((a) => `${a.ruleKey}:${a.subject}:${a.severity}`).sort(),
    ).toEqual([
      'disk_high:/data:warning',
      'disk_high:C::critical',
      'gpu_high:0:warning',
    ]);
  });
});

describe('false positives on normal load', () => {
  function rng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  it('raises no alert in 24 hours of noisy normal load with short spikes', () => {
    const random = rng(42);
    const noise = new Map<number, number>();
    const jitter = (t: number): number => {
      const k = Math.floor(t / 2);
      let v = noise.get(k);
      if (v === undefined) {
        v = random();
        noise.set(k, v);
        if (noise.size > 4000) noise.delete(k - 4000);
      }
      return v;
    };
    // A 4-minute spike every 90 minutes: shorter than the 5-minute window, so it must never alert.
    const spiky =
      (base: number, spike: number): SeriesFn =>
      (t) =>
        (t % 5400 < 240 && t > 600 ? spike : base) + (jitter(t) - 0.5) * 10;
    const { db, cycles } = simulate({
      rules,
      startMs: START,
      toS: 86_400,
      machines: [
        {
          ip: IP,
          cpu: spiky(35, 97),
          mem: spiky(60, 92),
          disk: { 'C:': () => 60, '/data': () => 70 },
          gpu: { '0': spiky(30, 100) },
        },
      ],
    });
    expect(cycles).toBe(5761);
    expect(db.alerts).toEqual([]);
    expect(db.outcomes).toEqual({});
  }, 60_000);
});
