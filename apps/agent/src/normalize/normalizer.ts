// The normalization layer (E4-7): raw collector output in, contract samples out. Nothing reaches the API that
// the contract schemas would reject, and nothing is invented:
//   - an unavailable, denied or failed metric is `null`, never 0;
//   - every value is range-checked on its own, so one bad value is nulled and logged without losing the rest;
//   - rates come from cumulative counters: the first reading and a counter reset give `null`;
//   - a sample is validated against the E3-6 schemas as a last guard; one that still fails is dropped and counted.
import {
  deviceSampleSchema,
  fastSampleSchema,
  slowSampleSchema,
} from '@smd/api-contracts';
import type { DeviceSample, FastSample, SlowSample } from '@smd/api-contracts';
import { MAX_DEVICE_NAME_LENGTH } from '@smd/shared-types';
import type { CollectorResult } from '../collectors/types.js';
import type { Logger } from '../logging/types.js';
import { CounterRates, MAX_RATE_PER_SECOND } from './rates.js';
import type {
  RawCpu,
  RawDiskIo,
  RawGpu,
  RawMemory,
  RawNetTotals,
  RawNic,
  RawVolume,
} from './raw.js';

/** Percentages may overshoot 100 or undershoot 0 by this much through rounding; more is a measurement error. */
const PERCENT_TOLERANCE = 0.5;

export interface NormalizerStats {
  readonly emitted: { fast: number; slow: number; devices: number };
  /** Whole samples rejected by the contract check. */
  readonly droppedSamples: number;
  /** Single values set to null because they were out of range or inconsistent. */
  readonly rejectedFields: number;
  /** Samples with nothing available at all, not sent. */
  readonly emptySamples: number;
}

type Num = number | null;

export class Normalizer {
  private readonly rates = new CounterRates();
  private readonly counts = {
    fast: 0,
    slow: 0,
    devices: 0,
    dropped: 0,
    rejected: 0,
    empty: 0,
  };

  constructor(private readonly logger: Logger) {}

  stats(): NormalizerStats {
    return {
      emitted: {
        fast: this.counts.fast,
        slow: this.counts.slow,
        devices: this.counts.devices,
      },
      droppedSamples: this.counts.dropped,
      rejectedFields: this.counts.rejected,
      emptySamples: this.counts.empty,
    };
  }

  // ---- value checks: each returns the cleaned value or null, and counts + logs a rejection ----

  private reject(field: string, reason: string): null {
    this.counts.rejected += 1;
    this.logger.log('warn', 'normalizer', `Rejected ${field}: ${reason}`, {
      field,
    });
    return null;
  }

  private percent(field: string, value: number | null | undefined): Num {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value)) return this.reject(field, 'not a number');
    if (value > 100 + PERCENT_TOLERANCE || value < -PERCENT_TOLERANCE) {
      return this.reject(field, 'outside 0 to 100');
    }
    return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
  }

  private bytes(field: string, value: number | null | undefined): Num {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value) || value < 0) {
      return this.reject(field, 'negative or not a number');
    }
    return Math.round(value);
  }

  private nonNegative(field: string, value: number | null | undefined): Num {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value) || value < 0) {
      return this.reject(field, 'negative or not a number');
    }
    return value;
  }

  private celsius(field: string, value: number | null | undefined): Num {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value) || value < -50 || value > 150) {
      return this.reject(field, 'outside -50 to 150');
    }
    return value;
  }

  /** A rate from a cumulative counter; `null` for the first reading, a reset or an implausible value. */
  private rate(
    field: string,
    key: string,
    value: number | null | undefined,
    atMs: number,
  ): Num {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value) || value < 0) {
      return this.reject(field, 'counter is negative or not a number');
    }
    const rate = this.rates.rate(key, value, atMs);
    if (rate === null) return null;
    if (rate > MAX_RATE_PER_SECOND)
      return this.reject(field, 'implausibly high rate');
    return rate;
  }

  /**
   * The time rates are computed from: the monotonic reading when given (a wall-clock step then cannot distort
   * a rate), otherwise the sample time. The sample time is still validated, as it is what gets sent.
   */
  private time(
    sampleTime: Date,
    what: string,
    monotonicMs?: number,
  ): number | null {
    const at = sampleTime.getTime();
    if (Number.isNaN(at)) {
      this.counts.dropped += 1;
      this.logger.log(
        'error',
        'normalizer',
        `Dropped a ${what} sample: invalid sample time`,
      );
      return null;
    }
    return monotonicMs ?? at;
  }

  /** Validates against the contract; an invalid sample is dropped and counted, an all-null one is skipped. */
  private finish<T extends { sample_time: string }>(
    kind: 'fast' | 'slow' | 'devices',
    candidate: Record<string, unknown>,
    parse: (
      value: unknown,
    ) =>
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[] }[] } },
  ): T | undefined {
    const values = Object.entries(candidate).filter(
      ([key]) =>
        key !== 'sample_time' &&
        key !== 'kind' &&
        key !== 'device' &&
        key !== 'mem_total_bytes',
    );
    if (values.every(([, value]) => value === null || value === undefined)) {
      this.counts.empty += 1;
      return undefined;
    }
    const parsed = parse(candidate);
    if (!parsed.success) {
      this.counts.dropped += 1;
      // Paths only: a value is never echoed.
      this.logger.log(
        'error',
        'normalizer',
        `Dropped a ${kind} sample that failed the contract check`,
        {
          fields: parsed.error.issues.map(
            (issue) => issue.path.join('.') || '$',
          ),
        },
      );
      return undefined;
    }
    this.counts[kind] += 1;
    return parsed.data;
  }

  // ---- fast: CPU and RAM ----

  fast(
    sampleTime: Date,
    input: { cpu: CollectorResult<RawCpu>; memory: CollectorResult<RawMemory> },
    monotonicMs?: number,
  ): FastSample | undefined {
    const at = this.time(sampleTime, 'fast', monotonicMs);
    if (at === null) return undefined;

    let cpuPct: Num = null;
    let cpuUser: Num = null;
    let cpuSystem: Num = null;
    let load: Num = null;
    if (input.cpu.status === 'ok') {
      const raw = input.cpu.value;
      const counters = [raw.user, raw.system, raw.idle, raw.total];
      if (counters.every((value) => Number.isFinite(value) && value >= 0)) {
        const step = this.rates.deltas('cpu', counters, at);
        const [dUser, dSystem, dIdle, dTotal] = step?.deltas ?? [];
        if (step && dTotal !== undefined && dTotal > 0) {
          cpuPct = this.percent('cpu_pct', 100 * (1 - (dIdle ?? 0) / dTotal));
          cpuUser = this.percent('cpu_user_pct', (100 * (dUser ?? 0)) / dTotal);
          cpuSystem = this.percent(
            'cpu_system_pct',
            (100 * (dSystem ?? 0)) / dTotal,
          );
        }
      } else {
        this.reject('cpu counters', 'negative or not a number');
      }
      load = this.nonNegative('load_avg_1', raw.loadAvg1);
    }

    let memUsed: Num = null;
    let memTotal: Num = null;
    let swap: Num = null;
    if (input.memory.status === 'ok') {
      const raw = input.memory.value;
      const total = this.bytes('mem_total_bytes', raw.totalBytes);
      const available = this.bytes('mem_available_bytes', raw.availableBytes);
      if (
        total !== null &&
        total >= 1 &&
        available !== null &&
        available <= total
      ) {
        memTotal = total;
        memUsed = total - available;
      } else if (total !== null && available !== null) {
        this.reject(
          'memory',
          'available memory exceeds the total, or the total is zero',
        );
      }
      swap = this.bytes('swap_used_bytes', raw.swapUsedBytes);
    }

    return this.finish(
      'fast',
      {
        sample_time: sampleTime.toISOString(),
        cpu_pct: cpuPct,
        cpu_user_pct: cpuUser,
        cpu_system_pct: cpuSystem,
        load_avg_1: load,
        mem_used_bytes: memUsed,
        mem_total_bytes: memTotal,
        swap_used_bytes: swap,
      },
      (value) => fastSampleSchema.safeParse(value) as never,
    );
  }

  // ---- slow: GPU, disk and network totals ----

  slow(
    sampleTime: Date,
    input: {
      gpu: CollectorResult<RawGpu>;
      diskIo: CollectorResult<RawDiskIo>;
      volumes: CollectorResult<readonly RawVolume[]>;
      net: CollectorResult<RawNetTotals>;
    },
    monotonicMs?: number,
  ): SlowSample | undefined {
    const at = this.time(sampleTime, 'slow', monotonicMs);
    if (at === null) return undefined;

    // With several GPUs: the busiest and hottest, and the memory and power summed.
    let gpuUtil: Num = null;
    let gpuMem: Num = null;
    let gpuTemp: Num = null;
    let gpuPower: Num = null;
    if (input.gpu.status === 'ok') {
      const utils: number[] = [];
      const mems: number[] = [];
      const temps: number[] = [];
      const powers: number[] = [];
      for (const device of input.gpu.value.devices) {
        const util = this.percent('gpu_util_pct', device.utilPct);
        const mem = this.bytes('gpu_mem_used_bytes', device.memUsedBytes);
        const temp = this.celsius('gpu_temp_c', device.tempC);
        const power = this.nonNegative('gpu_power_w', device.powerW);
        if (util !== null) utils.push(util);
        if (mem !== null) mems.push(mem);
        if (temp !== null) temps.push(temp);
        if (power !== null) powers.push(power);
      }
      if (utils.length > 0) gpuUtil = Math.max(...utils);
      if (mems.length > 0) gpuMem = mems.reduce((a, b) => a + b, 0);
      if (temps.length > 0) gpuTemp = Math.max(...temps);
      if (powers.length > 0) gpuPower = powers.reduce((a, b) => a + b, 0);
    }

    let diskRead: Num = null;
    let diskWrite: Num = null;
    if (input.diskIo.status === 'ok') {
      diskRead = this.rate(
        'disk_read_bps',
        'disk.read',
        input.diskIo.value.readBytes,
        at,
      );
      diskWrite = this.rate(
        'disk_write_bps',
        'disk.write',
        input.diskIo.value.writeBytes,
        at,
      );
    }

    let usedPctMax: Num = null;
    if (input.volumes.status === 'ok') {
      for (const volume of input.volumes.value) {
        if (
          !(volume.totalBytes > 0) ||
          volume.usedBytes < 0 ||
          volume.usedBytes > volume.totalBytes
        ) {
          this.reject('disk_used_pct_max', 'a volume reports used above total');
          continue;
        }
        const pct = this.percent(
          'disk_used_pct_max',
          (100 * volume.usedBytes) / volume.totalBytes,
        );
        if (pct !== null) usedPctMax = Math.max(usedPctMax ?? 0, pct);
      }
    }

    let netRx: Num = null;
    let netTx: Num = null;
    if (input.net.status === 'ok') {
      netRx = this.rate('net_rx_bps', 'net.rx', input.net.value.rxBytes, at);
      netTx = this.rate('net_tx_bps', 'net.tx', input.net.value.txBytes, at);
    }

    return this.finish(
      'slow',
      {
        sample_time: sampleTime.toISOString(),
        gpu_util_pct: gpuUtil,
        gpu_mem_used_bytes: gpuMem,
        gpu_temp_c: gpuTemp,
        gpu_power_w: gpuPower,
        disk_read_bps: diskRead,
        disk_write_bps: diskWrite,
        disk_used_pct_max: usedPctMax,
        net_rx_bps: netRx,
        net_tx_bps: netTx,
      },
      (value) => slowSampleSchema.safeParse(value) as never,
    );
  }

  // ---- devices: per disk, interface and GPU ----

  devices(
    sampleTime: Date,
    input: {
      volumes: CollectorResult<readonly RawVolume[]>;
      nics: CollectorResult<readonly RawNic[]>;
      gpus: CollectorResult<RawGpu>;
    },
    monotonicMs?: number,
  ): DeviceSample[] {
    const at = this.time(sampleTime, 'device', monotonicMs);
    if (at === null) return [];
    const stamp = sampleTime.toISOString();
    const out: DeviceSample[] = [];
    const keep = (sample: DeviceSample | undefined) => {
      if (sample) out.push(sample);
    };
    const nameOk = (device: string): boolean =>
      device.length >= 1 && device.length <= MAX_DEVICE_NAME_LENGTH;

    const seenDisks = new Set<string>();
    if (input.volumes.status === 'ok') {
      for (const volume of input.volumes.value) {
        if (!nameOk(volume.device)) {
          this.counts.dropped += 1;
          this.logger.log(
            'error',
            'normalizer',
            'Dropped a disk sample: the device name is empty or too long',
          );
          continue;
        }
        const readKey = `disk:${volume.device}:read`;
        const writeKey = `disk:${volume.device}:write`;
        seenDisks.add(readKey).add(writeKey);
        let used = this.bytes('used_bytes', volume.usedBytes);
        let total = this.bytes('total_bytes', volume.totalBytes);
        if (used !== null && total !== null && used > total) {
          this.reject('used_bytes', 'used exceeds total');
          used = null;
          total = null;
        }
        keep(
          this.finish(
            'devices',
            {
              sample_time: stamp,
              kind: 'disk',
              device: volume.device,
              used_bytes: used,
              total_bytes: total,
              read_bps: this.rate('read_bps', readKey, volume.readBytes, at),
              write_bps: this.rate(
                'write_bps',
                writeKey,
                volume.writeBytes,
                at,
              ),
            },
            (value) => deviceSampleSchema.safeParse(value) as never,
          ),
        );
      }
    }
    // Only a successful reading says which devices exist; a timeout or error keeps the baselines.
    if (input.volumes.status === 'ok') this.rates.prune('disk:', seenDisks);

    const seenNics = new Set<string>();
    if (input.nics.status === 'ok') {
      for (const nic of input.nics.value) {
        if (!nameOk(nic.device)) {
          this.counts.dropped += 1;
          this.logger.log(
            'error',
            'normalizer',
            'Dropped an interface sample: the device name is empty or too long',
          );
          continue;
        }
        const rxKey = `nic:${nic.device}:rx`;
        const txKey = `nic:${nic.device}:tx`;
        seenNics.add(rxKey).add(txKey);
        keep(
          this.finish(
            'devices',
            {
              sample_time: stamp,
              kind: 'nic',
              device: nic.device,
              rx_bps: this.rate('rx_bps', rxKey, nic.rxBytes, at),
              tx_bps: this.rate('tx_bps', txKey, nic.txBytes, at),
            },
            (value) => deviceSampleSchema.safeParse(value) as never,
          ),
        );
      }
    }
    if (input.nics.status === 'ok') this.rates.prune('nic:', seenNics);

    if (input.gpus.status === 'ok') {
      for (const gpu of input.gpus.value.devices) {
        if (!nameOk(gpu.device)) {
          this.counts.dropped += 1;
          this.logger.log(
            'error',
            'normalizer',
            'Dropped a GPU sample: the device name is empty or too long',
          );
          continue;
        }
        keep(
          this.finish(
            'devices',
            {
              sample_time: stamp,
              kind: 'gpu',
              device: gpu.device,
              util_pct: this.percent('util_pct', gpu.utilPct),
              mem_used_bytes: this.bytes('mem_used_bytes', gpu.memUsedBytes),
              temp_c: this.celsius('temp_c', gpu.tempC),
            },
            (value) => deviceSampleSchema.safeParse(value) as never,
          ),
        );
      }
    }
    return out;
  }
}
