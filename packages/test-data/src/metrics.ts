// A seeded metric model per machine (E11-2). Values are a function of the machine and the sample time only, so a
// replayed or out-of-order sample is identical and tests can compute expectations. Shapes follow the A3 contract.
import type { MetricsBatchInput } from '@smd/api-contracts';
import type { MachineProfile } from './machines.js';
import { unitAt } from './prng.js';

export type FastSampleInput = NonNullable<MetricsBatchInput['fast']>[number];
export type SlowSampleInput = NonNullable<MetricsBatchInput['slow']>[number];
export type DeviceSampleInput = NonNullable<
  MetricsBatchInput['devices']
>[number];

/** Start of the model's world: disk growth counts from here. */
export const MODEL_EPOCH_MS = Date.UTC(2026, 0, 1);
const DAY_MS = 86_400_000;
const GROWTH_CYCLE_DAYS = 40;

/** A window in which a machine's CPU is forced to a level (for alert and recommendation scenarios). */
export interface CpuBurst {
  readonly fromMs: number;
  readonly toMs: number;
  readonly cpuPct: number;
}

export interface MetricModelOptions {
  readonly bursts?: readonly CpuBurst[];
}

export interface MetricModel {
  fast(timeMs: number): FastSampleInput;
  slow(timeMs: number): SlowSampleInput;
  devices(timeMs: number): DeviceSampleInput[];
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));
const round1 = (value: number): number => Math.round(value * 10) / 10;
const iso = (timeMs: number): string => new Date(timeMs).toISOString();

export function createMetricModel(
  machine: MachineProfile,
  options: MetricModelOptions = {},
): MetricModel {
  const phase = unitAt(machine.seed, 1) * Math.PI * 2;
  const bursts = options.bursts ?? [];

  const cpuAt = (t: number): number => {
    const forced = bursts.find((b) => t >= b.fromMs && t < b.toMs);
    if (forced) return clamp(forced.cpuPct, 0, 100);
    const daily = 12 * Math.sin((2 * Math.PI * t) / DAY_MS + phase);
    const slowWave = 5 * Math.sin((2 * Math.PI * t) / 600_000 + phase);
    const noise = (unitAt(machine.seed, t) - 0.5) * 8;
    return clamp(machine.baseline.cpuPct + daily + slowWave + noise, 0, 100);
  };
  const memPctAt = (t: number): number =>
    clamp(
      machine.baseline.memPct +
        6 * Math.sin((2 * Math.PI * t) / 3_600_000 + phase) +
        (unitAt(machine.seed, t + 7) - 0.5) * 2,
      1,
      99,
    );
  const diskUsedPct = (t: number, index: number): number => {
    const disk = machine.disks[index];
    if (!disk) return 0;
    const days = ((t - MODEL_EPOCH_MS) / DAY_MS) % GROWTH_CYCLE_DAYS;
    return clamp(disk.initialUsedPct + disk.growthPctPerDay * days, 0, 95);
  };
  const netBps = (t: number): number =>
    Math.round(machine.baseline.netBps * (0.5 + unitAt(machine.seed, t + 13)));
  const diskBps = (t: number): number =>
    Math.round(machine.baseline.diskBps * (0.5 + unitAt(machine.seed, t + 17)));
  const gpuUtil = (t: number): number =>
    round1(clamp(20 + 40 * unitAt(machine.seed, t + 19), 0, 100));

  return {
    fast(t) {
      const cpu = cpuAt(t);
      const memPct = memPctAt(t);
      const used = Math.floor((machine.ramTotalBytes * memPct) / 100);
      return {
        sample_time: iso(t),
        cpu_pct: round1(cpu),
        cpu_user_pct: round1(cpu * 0.7),
        cpu_system_pct: round1(cpu * 0.3),
        ...(machine.osFamily === 'linux'
          ? { load_avg_1: round1((cpu / 100) * machine.cpuLogicalCores) }
          : {}),
        mem_used_bytes: used,
        mem_total_bytes: machine.ramTotalBytes,
        swap_used_bytes: 0,
      };
    },
    slow(t) {
      const gpu = machine.gpu;
      return {
        sample_time: iso(t),
        gpu_util_pct: gpu ? gpuUtil(t) : null,
        gpu_mem_used_bytes: gpu
          ? Math.floor(
              gpu.memTotalBytes * (0.2 + 0.3 * unitAt(machine.seed, t + 23)),
            )
          : null,
        gpu_temp_c: gpu ? round1(45 + 25 * unitAt(machine.seed, t + 29)) : null,
        gpu_power_w: gpu
          ? round1(60 + 120 * unitAt(machine.seed, t + 31))
          : null,
        disk_read_bps: diskBps(t),
        disk_write_bps: Math.round(diskBps(t) * 0.6),
        disk_used_pct_max: round1(
          Math.max(...machine.disks.map((_, i) => diskUsedPct(t, i))),
        ),
        net_rx_bps: netBps(t),
        net_tx_bps: Math.round(netBps(t) * 0.4),
      };
    },
    devices(t) {
      const out: DeviceSampleInput[] = [];
      machine.disks.forEach((disk, i) => {
        out.push({
          sample_time: iso(t),
          kind: 'disk',
          device: disk.device,
          used_bytes: Math.floor((disk.totalBytes * diskUsedPct(t, i)) / 100),
          total_bytes: disk.totalBytes,
          read_bps: diskBps(t),
          write_bps: Math.round(diskBps(t) * 0.6),
        });
      });
      for (const nic of machine.nics) {
        out.push({
          sample_time: iso(t),
          kind: 'nic',
          device: nic,
          rx_bps: netBps(t),
          tx_bps: Math.round(netBps(t) * 0.4),
        });
      }
      if (machine.gpu) {
        out.push({
          sample_time: iso(t),
          kind: 'gpu',
          device: machine.gpu.device,
          util_pct: gpuUtil(t),
          mem_used_bytes: Math.floor(
            machine.gpu.memTotalBytes *
              (0.2 + 0.3 * unitAt(machine.seed, t + 23)),
          ),
          temp_c: round1(45 + 25 * unitAt(machine.seed, t + 29)),
        });
      }
      return out;
    },
  };
}

export interface BatchOptions {
  /** Sample times are `fromMs`, `fromMs + step`, ... for `seconds` of data. */
  readonly fromMs: number;
  readonly seconds: number;
  /** The batch id; the caller supplies it so duplicates can be built on purpose. */
  readonly batchId: string;
  readonly sentAtMs: number;
}

/** A batch at the default cadences: fast every 2 s, slow every 5 s, devices every 30 s. */
export function buildMetricsBatch(
  machine: MachineProfile,
  model: MetricModel,
  options: BatchOptions,
): MetricsBatchInput {
  const { fromMs, seconds } = options;
  const toMs = fromMs + seconds * 1000;
  const times = (stepMs: number): number[] => {
    const first = Math.ceil(fromMs / stepMs) * stepMs;
    const out: number[] = [];
    for (let t = first; t < toMs; t += stepMs) out.push(t);
    return out;
  };
  return {
    batch_id: options.batchId,
    sent_at: iso(options.sentAtMs),
    reported_ip: machine.ip,
    fast: times(2000).map((t) => model.fast(t)),
    slow: times(5000).map((t) => model.slow(t)),
    devices: times(30_000).flatMap((t) => model.devices(t)),
  };
}
