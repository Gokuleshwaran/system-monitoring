// 100-machine measurement of the evaluation and planning work of one cycle (E9-13). Run on demand, never in CI:
//   pnpm --filter @smd/api test:load
// It measures the pure part (bucketing, evaluation, planning) on realistic data volumes; the database reads and the
// apply call are measured separately against a seeded database in the performance phase. Target for the whole
// cycle: under 2 seconds at p95 for 100 machines (docs/analytics/design.md).
import { describe, expect, it } from 'vitest';
import { settledBuckets } from './buckets.js';
import { evaluateCycle, type MachineInput, type Rule } from './evaluate.js';
import { planActions } from './lifecycle.js';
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

const NOW = 1_700_000_010_000;
const starts = settledBuckets(NOW, 20);
const fromMs = (starts[0] ?? NOW) - 60_000;

function series(everyS: number, value: (i: number) => number): Sample[] {
  const out: Sample[] = [];
  for (let at = fromMs; at < NOW - 15_000; at += everyS * 1000)
    out.push({ at, value: value(out.length) });
  return out;
}

function machines(count: number): MachineInput[] {
  return Array.from({ length: count }, (_, m) => ({
    ip: `10.1.${Math.floor(m / 250)}.${(m % 250) + 1}`,
    heartbeatAgeSeconds: 7,
    samples: new Map([
      ['cpu_pct', new Map([['', series(2, (i) => 30 + ((i * 7 + m) % 20))]])],
      [
        'mem_used_pct',
        new Map([['', series(2, (i) => 55 + ((i * 3 + m) % 10))]]),
      ],
      [
        'disk_used_pct',
        new Map([
          ['C:', series(30, () => 60)],
          ['D:', series(30, () => 70)],
        ]),
      ],
      ['gpu_util_pct', new Map([['0', series(5, (i) => 20 + ((i + m) % 30))]])],
    ]),
  }));
}

describe('100-machine cycle (pure part)', () => {
  it('evaluates and plans 100 machines well inside the budget', () => {
    const input = machines(100);
    const timings: number[] = [];
    let actions = 0;
    for (let run = 0; run < 30; run += 1) {
      const t0 = performance.now();
      const observations = evaluateCycle(input, rules, starts);
      actions += planActions(observations, rules, []).length;
      timings.push(performance.now() - t0);
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(timings.length * 0.95) - 1] ?? Infinity;
    console.log(
      `evaluate+plan, 100 machines: p50 ${timings[15]?.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`,
    );
    expect(actions).toBe(0); // normal load raises nothing
    expect(p95).toBeLessThan(500);
  });
  it('scales to 500 machines without a blow-up', () => {
    const input = machines(500);
    const t0 = performance.now();
    evaluateCycle(input, rules, starts);
    const ms = performance.now() - t0;
    console.log(`evaluate, 500 machines: ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(2500);
  });
});
