import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import {
  LatestMetricsRepository,
  buildLatestMetrics,
} from './latest-metrics.js';
import type {
  DeviceRow,
  FastSampleRow,
  LatestSnapshot,
  SlowSampleRow,
} from './latest-metrics.js';

const T1 = new Date('2026-12-05T10:00:00.000Z');
const T2 = new Date('2026-12-05T10:00:05.000Z');
const T3 = new Date('2026-12-05T10:00:30.000Z');

const FAST: FastSampleRow = {
  sampledAt: T1,
  cpuPct: 12.5,
  cpuUserPct: 8,
  cpuSystemPct: 4.5,
  loadAvg1: null,
  memUsedBytes: 4_000,
  memUsedPct: 50,
  swapUsedBytes: 0,
};
const SLOW: SlowSampleRow = {
  sampledAt: T2,
  gpuUtilPct: 33,
  gpuMemUsedBytes: 100,
  gpuTempC: 61,
  gpuPowerW: 80,
  diskReadBps: 10,
  diskWriteBps: 20,
  diskUsedPctMax: 71,
  netRxBps: 5,
  netTxBps: 6,
};
const disk = (device: string, at = T3): DeviceRow => ({
  kind: 'disk',
  sampledAt: at,
  device,
  usedBytes: 1,
  totalBytes: 2,
  readBps: 3,
  writeBps: 4,
  rxBps: null,
  txBps: null,
  utilPct: null,
  memUsedBytes: null,
  tempC: null,
});

const BASE: LatestSnapshot = {
  ip: '10.0.0.11',
  ramTotalBytes: 8_000,
  gpuStatus: 'supported',
  fast: FAST,
  slow: SLOW,
  devices: [],
};

describe('buildLatestMetrics', () => {
  it('reports every group as available with its own sample time', () => {
    const view = buildLatestMetrics({ ...BASE, devices: [disk('C:')] });
    expect(view.cpu).toMatchObject({
      available: true,
      sampledAt: T1,
      cpuPct: 12.5,
    });
    expect(view.memory).toMatchObject({
      available: true,
      totalBytes: 8_000,
      usedPct: 50,
    });
    expect(view.gpu).toMatchObject({
      available: true,
      sampledAt: T2,
      utilPct: 33,
    });
    expect(view.disk).toMatchObject({
      available: true,
      sampledAt: T3,
      usedPctMax: 71,
    });
    expect(view.network).toMatchObject({ available: true, rxBps: 5 });
  });

  it('keeps a missing value null and never turns it into 0 (load average on Windows)', () => {
    const view = buildLatestMetrics(BASE);
    expect(view.cpu.available && view.cpu.loadAvg1).toBeNull();
  });

  it('marks everything unavailable for a machine that never sent a sample', () => {
    const view = buildLatestMetrics({ ...BASE, fast: null, slow: null });
    expect(view.cpu).toEqual({ available: false });
    expect(view.memory).toEqual({ available: false });
    expect(view.gpu).toEqual({ available: false });
    expect(view.disk).toEqual({ available: false });
    expect(view.network).toEqual({ available: false });
    expect(view.gpus).toEqual([]);
  });

  it('hides the GPU of a machine whose GPU is not supported, even if a row has values', () => {
    for (const gpuStatus of ['unsupported', 'permission_denied'] as const) {
      const view = buildLatestMetrics({ ...BASE, gpuStatus });
      expect(view.gpu).toEqual({ available: false });
    }
  });

  it('treats a group whose values are all null as unavailable', () => {
    const view = buildLatestMetrics({
      ...BASE,
      fast: {
        ...FAST,
        cpuPct: null,
        cpuUserPct: null,
        cpuSystemPct: null,
        loadAvg1: null,
      },
      slow: {
        ...SLOW,
        gpuUtilPct: null,
        gpuMemUsedBytes: null,
        gpuTempC: null,
        gpuPowerW: null,
      },
    });
    expect(view.cpu).toEqual({ available: false });
    expect(view.gpu).toEqual({ available: false });
    expect(view.memory.available).toBe(true);
  });

  it('keeps a zero as a real value (0 is a measurement, null is not)', () => {
    const view = buildLatestMetrics({ ...BASE, fast: { ...FAST, cpuPct: 0 } });
    expect(view.cpu.available && view.cpu.cpuPct).toBe(0);
  });

  it('lists volumes, interfaces and GPUs from the device rows', () => {
    const nic: DeviceRow = {
      ...disk('eth0'),
      kind: 'nic',
      rxBps: 7,
      txBps: 8,
      usedBytes: null,
      totalBytes: null,
      readBps: null,
      writeBps: null,
    };
    const gpu: DeviceRow = {
      ...disk('0'),
      kind: 'gpu',
      utilPct: 9,
      memUsedBytes: 10,
      tempC: 55,
      usedBytes: null,
      totalBytes: null,
      readBps: null,
      writeBps: null,
    };
    const view = buildLatestMetrics({
      ...BASE,
      devices: [disk('C:'), disk('D:'), nic, gpu],
    });
    expect(
      view.disk.available && view.disk.volumes.map((v) => v.device),
    ).toEqual(['C:', 'D:']);
    expect(view.network.available && view.network.interfaces).toEqual([
      { device: 'eth0', rxBps: 7, txBps: 8 },
    ]);
    expect(view.gpus).toEqual([
      { device: '0', utilPct: 9, memUsedBytes: 10, tempC: 55 },
    ]);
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
  return { repo: new LatestMetricsRepository(db), calls };
}

describe('LatestMetricsRepository', () => {
  it('returns null for an unknown machine after a single query', async () => {
    const { repo, calls } = fake([[]]);
    expect(await repo.latest('10.9.9.9')).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('sends the IP only as a parameter, in every query', async () => {
    const evil = "10.0.0.1'; drop table app.machines; --";
    const { repo, calls } = fake([
      [{ ip: '10.0.0.11', ram_total_bytes: 8000, gpu_status: null }],
      [],
      [],
      [],
    ]);
    await repo.latest(evil);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.values).toEqual([evil]);
      expect(call.text).not.toContain('drop table');
      expect(call.text).toContain('$1::inet');
    }
  });

  it('maps rows and treats a machine without capabilities as GPU unsupported', async () => {
    const { repo } = fake([
      [{ ip: '10.0.0.11', ram_total_bytes: 8000, gpu_status: null }],
      [
        {
          sampled_at: T1,
          cpu_pct: 3,
          cpu_user_pct: null,
          cpu_system_pct: null,
          load_avg_1: 0.5,
          mem_used_bytes: 10,
          mem_used_pct: 1,
          swap_used_bytes: null,
        },
      ],
      [
        {
          sampled_at: T2,
          gpu_util_pct: 50,
          gpu_mem_used_bytes: null,
          gpu_temp_c: null,
          gpu_power_w: null,
          disk_read_bps: null,
          disk_write_bps: null,
          disk_used_pct_max: null,
          net_rx_bps: null,
          net_tx_bps: null,
        },
      ],
      [],
    ]);
    const view = await repo.latest('10.0.0.11');
    expect(view?.cpu).toMatchObject({
      available: true,
      cpuPct: 3,
      loadAvg1: 0.5,
    });
    expect(view?.gpu).toEqual({ available: false });
    expect(view?.disk).toEqual({ available: false });
  });

  it('only reads (no write statement) and never selects a credential column', async () => {
    const { repo, calls } = fake([
      [{ ip: '10.0.0.11', ram_total_bytes: null, gpu_status: 'supported' }],
      [],
      [],
      [],
    ]);
    await repo.latest('10.0.0.11');
    for (const call of calls) {
      expect(call.text).toMatch(/^\s*select/i);
      expect(call.text).not.toMatch(
        /insert|update|delete|credential|agent_id/i,
      );
    }
  });
});
