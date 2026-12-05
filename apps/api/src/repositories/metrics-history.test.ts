import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { MetricsHistoryRepository, mergeBuckets } from './metrics-history.js';
import type { FastRow, HistoryQuery, SlowRow } from './metrics-history.js';

const t = (s: string) => new Date(`2026-12-05T${s}Z`);

const fastRow = (
  time: Date,
  cpu: number | null,
  mem: number | null = 50,
): FastRow => ({
  t: time,
  cpu_avg: cpu,
  cpu_min: cpu,
  cpu_max: cpu,
  mem_avg: mem,
  mem_min: mem,
  mem_max: mem,
});
const slowRow = (time: Date, over: Partial<SlowRow> = {}): SlowRow => ({
  t: time,
  gpu_avg: null,
  gpu_min: null,
  gpu_max: null,
  disk_used_pct_max: 70,
  disk_read_bps: 10,
  disk_write_bps: 20,
  net_rx_bps: 30,
  net_tx_bps: 40,
  ...over,
});
const ALL = ['cpu', 'memory', 'gpu', 'disk', 'network'] as const;

describe('mergeBuckets', () => {
  it('merges fast and slow rows of the same bucket and returns ascending buckets', () => {
    const buckets = mergeBuckets(
      [fastRow(t('10:00:05'), 20), fastRow(t('10:00:00'), 10)],
      [slowRow(t('10:00:05'), { gpu_avg: 5, gpu_min: 1, gpu_max: 9 })],
      ALL,
    );
    expect(buckets.map((b) => b.t.toISOString())).toEqual([
      '2026-12-05T10:00:00.000Z',
      '2026-12-05T10:00:05.000Z',
    ]);
    expect(buckets[1]).toMatchObject({
      cpu: { avg: 20, min: 20, max: 20 },
      gpu: { avg: 5, min: 1, max: 9 },
      diskReadBps: 10,
      netTxBps: 40,
    });
    // a bucket with only a fast row keeps the slow metrics null
    expect(buckets[0]?.diskReadBps).toBeNull();
    expect(buckets[0]?.gpu).toEqual({ avg: null, min: null, max: null });
  });

  it('returns only the requested groups', () => {
    const [bucket] = mergeBuckets(
      [fastRow(t('10:00:00'), 10)],
      [slowRow(t('10:00:00'))],
      ['cpu'],
    );
    expect(bucket).toHaveProperty('cpu');
    for (const key of [
      'memory',
      'gpu',
      'diskReadBps',
      'netRxBps',
      'diskUsedPctMax',
    ]) {
      expect(bucket, key).not.toHaveProperty(key);
    }
  });

  it('omits a bucket with no value for the requested groups, instead of returning nulls', () => {
    const buckets = mergeBuckets(
      [],
      [
        slowRow(t('10:00:00')),
        slowRow(t('10:00:05'), { gpu_avg: 3, gpu_min: 3, gpu_max: 3 }),
      ],
      ['gpu'],
    );
    expect(buckets.map((b) => b.t.toISOString())).toEqual([
      '2026-12-05T10:00:05.000Z',
    ]);
  });

  it('keeps a measured 0 (it is data) and a gap stays a gap', () => {
    const buckets = mergeBuckets(
      [fastRow(t('10:00:00'), 0, null), fastRow(t('10:10:00'), 5, null)],
      [],
      ['cpu'],
    );
    expect(buckets).toHaveLength(2);
    expect(buckets[0]?.cpu?.avg).toBe(0);
  });

  it('returns nothing for no rows', () => {
    expect(mergeBuckets([], [], ALL)).toEqual([]);
  });
});

function fake(batches: unknown[][]) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  let n = 0;
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return (batches[n++] ?? []) as T[];
    },
  };
  return { repo: new MetricsHistoryRepository(db), calls };
}

const Q: HistoryQuery = {
  ip: '10.0.0.11',
  from: t('09:00:00'),
  to: t('10:00:00'),
  bucketSeconds: 15,
  source: 'raw',
  groups: ALL,
};

describe('MetricsHistoryRepository', () => {
  it('answers machine_not_found after one query for an unknown IP', async () => {
    const { repo, calls } = fake([[]]);
    expect(await repo.history(Q)).toEqual({ kind: 'machine_not_found' });
    expect(calls).toHaveLength(1);
  });

  it('reads the raw tables for a short window and passes the window and bucket as parameters', async () => {
    const { repo, calls } = fake([[{ ip: '10.0.0.11' }], [], []]);
    await repo.history(Q);
    expect(calls).toHaveLength(3);
    expect(calls[1]?.text).toContain('app.metric_samples_fast');
    expect(calls[2]?.text).toContain('app.metric_samples_slow');
    for (const call of calls.slice(1)) {
      expect(call.values).toEqual(['10.0.0.11', Q.from, Q.to, 15]);
      expect(call.text).not.toContain('metric_rollups_hourly');
    }
  });

  it('reads only the table a requested group needs', async () => {
    const cpuOnly = fake([[{ ip: '10.0.0.11' }], []]);
    await cpuOnly.repo.history({ ...Q, groups: ['cpu'] });
    expect(cpuOnly.calls.map((c) => c.text).join()).not.toContain(
      'metric_samples_slow',
    );
    expect(cpuOnly.calls).toHaveLength(2);

    const gpuOnly = fake([[{ ip: '10.0.0.11' }], []]);
    await gpuOnly.repo.history({ ...Q, groups: ['gpu'] });
    expect(gpuOnly.calls.map((c) => c.text).join()).not.toContain(
      'metric_samples_fast',
    );
    expect(gpuOnly.calls).toHaveLength(2);
  });

  it('reads only the hourly rollups for a long window, with weighted averages', async () => {
    const { repo, calls } = fake([
      [{ ip: '10.0.0.11' }],
      [
        {
          t: t('10:00:00'),
          cpu_avg: 12,
          cpu_min: 1,
          cpu_max: 90,
          mem_avg: 50,
          mem_min: 40,
          mem_max: 60,
          gpu_avg: null,
          gpu_min: null,
          gpu_max: null,
          disk_used_pct_max: 80,
          disk_read_bps: 1,
          disk_write_bps: 2,
          net_rx_bps: 3,
          net_tx_bps: 4,
        },
      ],
    ]);
    const result = await repo.history({
      ...Q,
      source: 'rollup',
      bucketSeconds: 3600,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.text).toContain('app.metric_rollups_hourly');
    expect(calls[1]?.text).toContain('sample_count');
    expect(calls[1]?.text).not.toContain('metric_samples_');
    expect(calls[1]?.values).toEqual(['10.0.0.11', Q.from, Q.to, 3600]);
    expect(result.kind === 'ok' && result.buckets[0]).toMatchObject({
      cpu: { avg: 12, min: 1, max: 90 },
      diskUsedPctMax: 80,
    });
  });

  it('never puts caller text in a statement and only reads', async () => {
    const evil = "10.0.0.1'; drop table app.machines; --";
    const raw = fake([[{ ip: '10.0.0.11' }], [], []]);
    await raw.repo.history({ ...Q, ip: evil });
    const rollup = fake([[{ ip: '10.0.0.11' }], []]);
    await rollup.repo.history({
      ...Q,
      ip: evil,
      source: 'rollup',
      bucketSeconds: 3600,
    });
    for (const call of [...raw.calls, ...rollup.calls]) {
      expect(call.values[0]).toBe(evil);
      expect(call.text).not.toContain('drop table');
      expect(call.text).toMatch(/^\s*select/i);
      expect(call.text).not.toMatch(/insert|update|delete/i);
    }
  });
});
