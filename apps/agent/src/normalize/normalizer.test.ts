import { describe, expect, it } from 'vitest';
import {
  deviceSampleSchema,
  fastSampleSchema,
  slowSampleSchema,
} from '@smd/api-contracts';
import { ok, unavailable } from '../collectors/types.js';
import type { CollectorResult } from '../collectors/types.js';
import type { LogFields, LogLevel, Logger } from '../logging/types.js';
import { CapabilityTracker } from './capabilities.js';
import { Normalizer } from './normalizer.js';
import type {
  RawCpu,
  RawDiskIo,
  RawGpu,
  RawMemory,
  RawNetTotals,
  RawNic,
  RawVolume,
} from './raw.js';

interface Entry {
  level: LogLevel;
  message: string;
  fields?: LogFields;
}

function makeLogger(): { logger: Logger; entries: Entry[] } {
  const entries: Entry[] = [];
  return {
    entries,
    logger: {
      log: (level, _component, message, fields) =>
        entries.push({ level, message, fields }),
    },
  };
}

const T0 = new Date('2026-12-04T10:00:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

const cpu = (
  user: number,
  system: number,
  idle: number,
  loadAvg1?: number | null,
): CollectorResult<RawCpu> =>
  ok({ user, system, idle, total: user + system + idle, loadAvg1 });
const mem = (
  totalBytes: number,
  availableBytes: number,
  swapUsedBytes?: number,
): CollectorResult<RawMemory> =>
  ok({ totalBytes, availableBytes, swapUsedBytes });
const denied = unavailable('permission_denied');
const unsupported = unavailable('unsupported');

describe('fast samples', () => {
  it('gives CPU percentages from tick deltas, and null on the first reading', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const first = n.fast(at(0), {
      cpu: cpu(100, 50, 850),
      memory: mem(1000, 400),
    });
    expect(first?.cpu_pct).toBeNull();
    expect(first?.mem_used_bytes).toBe(600);

    const second = n.fast(at(2), {
      cpu: cpu(130, 60, 910),
      memory: mem(1000, 400),
    });
    // deltas: user 30, system 10, idle 60, total 100
    expect(second?.cpu_pct).toBe(40);
    expect(second?.cpu_user_pct).toBe(30);
    expect(second?.cpu_system_pct).toBe(10);
    expect(fastSampleSchema.safeParse(second).success).toBe(true);
  });

  it('reports a denied or unsupported metric as null, never 0', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const sample = n.fast(at(0), { cpu: denied, memory: mem(1000, 250, 5) });
    expect(sample?.cpu_pct).toBeNull();
    expect(sample?.mem_used_bytes).toBe(750);
    expect(sample?.swap_used_bytes).toBe(5);

    const both = n.fast(at(2), {
      cpu: unsupported,
      memory: unavailable('error'),
    });
    expect(both).toBeUndefined();
    expect(n.stats().emptySamples).toBe(1);
  });

  it('rejects CPU above 100 to null and keeps the other metrics', () => {
    const { logger, entries } = makeLogger();
    const n = new Normalizer(logger);
    n.fast(at(0), { cpu: cpu(0, 0, 0), memory: mem(1000, 500) });
    // idle goes backwards relative to total is a counter reset (null); here user outruns total instead.
    const sample = n.fast(at(2), {
      cpu: ok({ user: 120, system: 0, idle: 0, total: 100 }),
      memory: mem(1000, 500),
    });
    expect(sample?.cpu_user_pct).toBeNull();
    expect(sample?.mem_used_bytes).toBe(500);
    expect(n.stats().rejectedFields).toBeGreaterThan(0);
    expect(entries.some((e) => e.message.includes('cpu_user_pct'))).toBe(true);
  });

  it('rejects impossible memory (available above total) instead of a negative value', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const sample = n.fast(at(0), {
      cpu: cpu(1, 1, 1, 0.5),
      memory: mem(1000, 2000),
    });
    expect(sample?.mem_used_bytes).toBeNull();
    expect(sample?.load_avg_1).toBe(0.5);
    const negative = n.fast(at(2), { cpu: denied, memory: mem(-5, 1) });
    expect(negative).toBeUndefined();
    expect(n.stats().rejectedFields).toBeGreaterThanOrEqual(2);
  });

  it('treats a counter decrease as null for that interval and starts a new baseline', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    n.fast(at(0), { cpu: cpu(500, 100, 400), memory: mem(10, 5) });
    const reset = n.fast(at(2), { cpu: cpu(10, 10, 10), memory: mem(10, 5) });
    expect(reset?.cpu_pct).toBeNull();
    const after = n.fast(at(4), { cpu: cpu(20, 20, 60), memory: mem(10, 5) });
    // deltas: user 10, system 10, idle 50, total 70
    expect(after?.cpu_pct).toBeCloseTo(100 * (1 - 50 / 70), 1);
  });

  it('drops a sample with an invalid sample time', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    expect(
      n.fast(new Date(Number.NaN), { cpu: cpu(1, 1, 1), memory: mem(10, 5) }),
    ).toBeUndefined();
    expect(n.stats().droppedSamples).toBe(1);
  });
});

describe('slow samples', () => {
  const volumes = (...v: RawVolume[]): CollectorResult<readonly RawVolume[]> =>
    ok(v);
  const io = (r: number, w: number): CollectorResult<RawDiskIo> =>
    ok({ readBytes: r, writeBytes: w });
  const net = (rx: number, tx: number): CollectorResult<RawNetTotals> =>
    ok({ rxBytes: rx, txBytes: tx });
  const gpu: CollectorResult<RawGpu> = ok({
    vendor: 'NVIDIA',
    devices: [
      { device: 'a', utilPct: 20, memUsedBytes: 100, tempC: 50, powerW: 30 },
      { device: 'b', utilPct: 80, memUsedBytes: 300, tempC: 70, powerW: 60 },
    ],
  });

  it('computes rates, takes the busiest GPU and the fullest disk', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const inputs = (r: number, w: number, rx: number, tx: number) => ({
      gpu,
      diskIo: io(r, w),
      volumes: volumes(
        { device: 'C', usedBytes: 50, totalBytes: 100 },
        { device: 'D', usedBytes: 90, totalBytes: 100 },
      ),
      net: net(rx, tx),
    });
    const first = n.slow(at(0), inputs(1000, 2000, 5000, 6000));
    expect(first?.disk_read_bps).toBeNull();
    expect(first?.net_rx_bps).toBeNull();
    expect(first?.gpu_util_pct).toBe(80);

    const second = n.slow(at(5), inputs(6000, 2000, 10000, 6500));
    expect(second?.disk_read_bps).toBe(1000);
    expect(second?.disk_write_bps).toBe(0);
    expect(second?.net_rx_bps).toBe(1000);
    expect(second?.net_tx_bps).toBe(100);
    expect(second?.gpu_mem_used_bytes).toBe(400);
    expect(second?.gpu_temp_c).toBe(70);
    expect(second?.gpu_power_w).toBe(90);
    expect(second?.disk_used_pct_max).toBe(90);
    expect(slowSampleSchema.safeParse(second).success).toBe(true);
  });

  it('keeps the other metrics when one collector is unavailable', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const sample = n.slow(at(0), {
      gpu: unsupported,
      diskIo: denied,
      volumes: volumes({ device: 'C', usedBytes: 10, totalBytes: 100 }),
      net: unavailable('error'),
    });
    expect(sample?.gpu_util_pct).toBeNull();
    expect(sample?.disk_used_pct_max).toBe(10);
  });

  it('nulls a volume that reports used above total', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const sample = n.slow(at(0), {
      gpu: unsupported,
      diskIo: denied,
      volumes: volumes({ device: 'C', usedBytes: 200, totalBytes: 100 }),
      net: unavailable('error'),
    });
    expect(sample).toBeUndefined();
    expect(n.stats().rejectedFields).toBe(1);
  });

  it('rejects an implausibly high rate', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const base = { gpu: unsupported, diskIo: denied, volumes: unsupported };
    n.slow(at(0), { ...base, net: net(0, 0) });
    const sample = n.slow(at(1), { ...base, net: net(5e12, 10) });
    expect(sample?.net_rx_bps).toBeNull();
    expect(sample?.net_tx_bps).toBe(10);
  });
});

describe('device samples', () => {
  const none = { volumes: unsupported, nics: unsupported, gpus: unsupported };

  it('emits disk, interface and GPU samples that pass the contract', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const call = (rx: number) =>
      n.devices(at(rx / 100), {
        volumes: ok<readonly RawVolume[]>([
          {
            device: 'C:',
            usedBytes: 10,
            totalBytes: 100,
            readBytes: rx,
            writeBytes: rx,
          },
        ]),
        nics: ok<readonly RawNic[]>([
          { device: 'eth0', rxBytes: rx, txBytes: rx * 2 },
          { device: 'eth1', rxBytes: 0, txBytes: 0 },
        ]),
        gpus: ok<RawGpu>({
          vendor: 'NVIDIA',
          devices: [
            { device: 'GPU 0', utilPct: 10, memUsedBytes: 5, tempC: 40 },
          ],
        }),
      });
    const first = call(0);
    // Interfaces have only rates, so their first reading (all null) is not emitted.
    expect(first).toHaveLength(2);
    const second = call(1000);
    expect(second).toHaveLength(4);
    const eth0 = second.find((s) => s.kind === 'nic' && s.device === 'eth0');
    expect(eth0).toMatchObject({ rx_bps: 100, tx_bps: 200 });
    for (const sample of second) {
      expect(deviceSampleSchema.safeParse(sample).success).toBe(true);
    }
  });

  it('drops a device with an empty or too long name and counts it', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const nics = (bytes: number) =>
      ok<readonly RawNic[]>([
        { device: '', rxBytes: bytes, txBytes: bytes },
        { device: 'x'.repeat(129), rxBytes: bytes, txBytes: bytes },
        { device: 'eth0', rxBytes: bytes, txBytes: bytes },
      ]);
    n.devices(at(0), { ...none, nics: nics(1) });
    const out = n.devices(at(1), { ...none, nics: nics(101) });
    expect(out.map((s) => s.device)).toEqual(['eth0']);
    expect(n.stats().droppedSamples).toBe(4);
  });

  it('forgets an interface that went away, so it starts fresh when it returns', () => {
    const { logger } = makeLogger();
    const n = new Normalizer(logger);
    const nic = (bytes: number) =>
      ok<readonly RawNic[]>([
        { device: 'eth0', rxBytes: bytes, txBytes: bytes },
      ]);
    n.devices(at(0), { ...none, nics: nic(0) });
    n.devices(at(30), { ...none, nics: ok<readonly RawNic[]>([]) });
    // Back after a gap: a new baseline, so no rate and nothing emitted yet.
    expect(n.devices(at(60), { ...none, nics: nic(10_000) })).toEqual([]);
    const next = n.devices(at(70), { ...none, nics: nic(10_100) });
    expect(next[0]).toMatchObject({ rx_bps: 10 });
  });

  it('returns nothing when every collector is unavailable', () => {
    const { logger } = makeLogger();
    expect(new Normalizer(logger).devices(at(0), none)).toEqual([]);
  });
});

describe('capabilities', () => {
  it('reports an unseen GPU as unsupported', () => {
    expect(new CapabilityTracker().heartbeatCapabilities()).toEqual({
      gpu_status: 'unsupported',
      gpu_vendor: null,
      gpu_count: null,
      gpu_driver_version: null,
      has_load_average: false,
    });
  });

  it('reports a supported GPU with vendor, count and driver', () => {
    const t = new CapabilityTracker();
    t.recordGpu(
      ok({
        vendor: 'NVIDIA',
        driverVersion: '555.10',
        devices: [{ device: 'a' }, { device: 'b' }],
      }),
    );
    expect(t.heartbeatCapabilities()).toMatchObject({
      gpu_status: 'supported',
      gpu_vendor: 'NVIDIA',
      gpu_count: 2,
      gpu_driver_version: '555.10',
    });
  });

  it('keeps the capability through a transient error but follows permission changes', () => {
    const t = new CapabilityTracker();
    t.recordGpu(ok({ vendor: 'NVIDIA', devices: [{ device: 'a' }] }));
    t.recordGpu(unavailable('error'));
    expect(t.get('gpu')).toEqual({ status: 'supported', degraded: true });
    expect(t.heartbeatCapabilities().gpu_status).toBe('supported');

    t.recordGpu(denied);
    expect(t.heartbeatCapabilities()).toMatchObject({
      gpu_status: 'permission_denied',
      gpu_vendor: null,
      gpu_count: null,
    });
  });

  it('tracks load average support from the CPU reading', () => {
    const t = new CapabilityTracker();
    t.recordCpu(cpu(1, 1, 1, 0.2));
    expect(t.heartbeatCapabilities().has_load_average).toBe(true);
    t.recordCpu(cpu(2, 2, 2));
    expect(t.heartbeatCapabilities().has_load_average).toBe(false);
    expect(Object.keys(t.snapshot())).toEqual(['cpu']);
  });
});
