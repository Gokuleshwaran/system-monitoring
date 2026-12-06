import { metricsBatchSchema } from '@smd/api-contracts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateMachines } from './machines.js';
import {
  MODEL_EPOCH_MS,
  buildMetricsBatch,
  createMetricModel,
} from './metrics.js';
import { assertSyntheticOnly } from './safety.js';

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const machines = generateMachines({
  count: 40,
  seed: 5,
  gpuShare: 0.5,
  windowsShare: 0.5,
});

describe('createMetricModel', () => {
  it('is a pure function of the machine and the time', () => {
    const m = machines[0]!;
    const a = createMetricModel(m);
    const b = createMetricModel(m);
    expect(a.fast(T0)).toEqual(b.fast(T0));
    expect(a.slow(T0)).toEqual(b.slow(T0));
    expect(a.devices(T0)).toEqual(b.devices(T0));
    expect(a.fast(T0)).not.toEqual(a.fast(T0 + 2000));
  });
  it('keeps every value in its valid range for every machine across a day', () => {
    for (const m of machines) {
      const model = createMetricModel(m);
      for (let t = T0; t < T0 + 86_400_000; t += 3_600_000 + 1234) {
        const f = model.fast(t);
        expect(f.cpu_pct).toBeGreaterThanOrEqual(0);
        expect(f.cpu_pct).toBeLessThanOrEqual(100);
        expect(f.mem_used_bytes ?? 0).toBeLessThanOrEqual(
          f.mem_total_bytes ?? 0,
        );
        const s = model.slow(t);
        expect(s.disk_used_pct_max).toBeLessThanOrEqual(95);
        for (const d of model.devices(t)) {
          if (d.kind === 'disk')
            expect(d.used_bytes ?? 0).toBeLessThanOrEqual(d.total_bytes ?? 0);
        }
      }
    }
  });
  it('reports no GPU as null (unavailable), never as zero, and load average only on Linux', () => {
    const noGpu = generateMachines({
      count: 5,
      seed: 2,
      gpuShare: 0,
      windowsShare: 0,
    })[0]!;
    const s = createMetricModel(noGpu).slow(T0);
    expect(s.gpu_util_pct).toBeNull();
    expect(s.gpu_temp_c).toBeNull();
    expect(createMetricModel(noGpu).fast(T0).load_avg_1).toBeDefined();
    const win = generateMachines({ count: 5, seed: 2, windowsShare: 1 })[0]!;
    expect(createMetricModel(win).fast(T0)).not.toHaveProperty('load_avg_1');
  });
  it('forces the CPU level inside a burst window only', () => {
    const m = machines[1]!;
    const model = createMetricModel(m, {
      bursts: [{ fromMs: T0, toMs: T0 + 60_000, cpuPct: 97 }],
    });
    expect(model.fast(T0 + 10_000).cpu_pct).toBe(97);
    expect(model.fast(T0 + 70_000).cpu_pct).not.toBe(97);
  });
  it('lets a disk grow over the days and then start a new cycle below 95%', () => {
    const m = machines[2]!;
    const model = createMetricModel(m);
    const day = 86_400_000;
    const early = model.slow(MODEL_EPOCH_MS + day).disk_used_pct_max ?? 0;
    const later = model.slow(MODEL_EPOCH_MS + 30 * day).disk_used_pct_max ?? 0;
    expect(later).toBeGreaterThanOrEqual(early);
    expect(
      model.slow(MODEL_EPOCH_MS + 200 * day).disk_used_pct_max ?? 0,
    ).toBeLessThanOrEqual(95);
  });
});

describe('buildMetricsBatch', () => {
  it('builds a batch the real A3 schema accepts, at the default cadences', () => {
    for (const m of machines) {
      const batch = buildMetricsBatch(m, createMetricModel(m), {
        fromMs: T0,
        seconds: 60,
        batchId: randomUUID(),
        sentAtMs: T0 + 60_000,
      });
      const parsed = metricsBatchSchema.safeParse(batch);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(batch.fast).toHaveLength(30);
      expect(batch.slow).toHaveLength(12);
      expect(batch.devices?.length ?? 0).toBeGreaterThanOrEqual(2);
      assertSyntheticOnly(batch);
    }
  });
  it('gives the same samples for the same times however the batch is cut (replay and reordering)', () => {
    const m = machines[3]!;
    const model = createMetricModel(m);
    const whole = buildMetricsBatch(m, model, {
      fromMs: T0,
      seconds: 60,
      batchId: randomUUID(),
      sentAtMs: T0,
    });
    const second = buildMetricsBatch(m, model, {
      fromMs: T0 + 30_000,
      seconds: 30,
      batchId: randomUUID(),
      sentAtMs: T0,
    });
    expect(whole.fast?.slice(15)).toEqual(second.fast);
  });
});
