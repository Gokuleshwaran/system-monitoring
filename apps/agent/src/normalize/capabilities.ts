// Capability reporting (E4-7): for each metric group, whether this host can provide it. An unsupported or
// denied metric is `null` in the sample and the capability says why; the heartbeat carries the summary the
// dashboard shows (`gpu_status`, vendor, count, driver, load-average support).
import type { Capabilities } from '@smd/api-contracts';
import type { GpuStatus } from '@smd/shared-types';
import type { CollectorResult } from '../collectors/types.js';
import type { RawCpu, RawGpu } from './raw.js';

export type MetricGroup =
  'cpu' | 'memory' | 'disk' | 'network' | 'gpu' | 'processes';

export type CapabilityStatus =
  'supported' | 'unsupported' | 'permission_denied';

export interface CapabilityEntry {
  readonly status: CapabilityStatus;
  /** True after a failed read that says nothing about support (a timeout, a parse error). */
  readonly degraded: boolean;
}

export class CapabilityTracker {
  private readonly entries = new Map<MetricGroup, CapabilityEntry>();
  private gpu: {
    vendor: string | null;
    count: number | null;
    driver: string | null;
  } = {
    vendor: null,
    count: null,
    driver: null,
  };
  private loadAverage = false;

  /**
   * Records the latest result of a group. An ordinary error does not change the capability (a hung query
   * does not make a GPU unsupported); it only marks the group degraded.
   */
  record(group: MetricGroup, result: CollectorResult<unknown>): void {
    const previous = this.entries.get(group);
    if (result.status === 'ok') {
      this.entries.set(group, { status: 'supported', degraded: false });
    } else if (result.reason === 'error') {
      this.entries.set(group, {
        status: previous?.status ?? 'unsupported',
        degraded: true,
      });
    } else {
      this.entries.set(group, { status: result.reason, degraded: false });
    }
  }

  recordCpu(result: CollectorResult<RawCpu>): void {
    this.record('cpu', result);
    if (result.status === 'ok') {
      this.loadAverage = typeof result.value.loadAvg1 === 'number';
    }
  }

  recordGpu(result: CollectorResult<RawGpu>): void {
    this.record('gpu', result);
    if (result.status === 'ok') {
      this.gpu = {
        vendor: result.value.vendor,
        count: result.value.devices.length,
        driver: result.value.driverVersion ?? null,
      };
    } else if (result.reason !== 'error') {
      this.gpu = { vendor: null, count: null, driver: null };
    }
  }

  get(group: MetricGroup): CapabilityEntry | undefined {
    return this.entries.get(group);
  }

  /** Every group seen so far, for the diagnostics report. */
  snapshot(): Record<string, CapabilityEntry> {
    return Object.fromEntries(this.entries);
  }

  /** The capabilities object of the heartbeat (E3-9). A GPU never reported on counts as unsupported. */
  heartbeatCapabilities(): Capabilities {
    const gpuStatus: GpuStatus =
      this.entries.get('gpu')?.status ?? 'unsupported';
    return {
      gpu_status: gpuStatus,
      gpu_vendor: gpuStatus === 'supported' ? this.gpu.vendor : null,
      gpu_count: gpuStatus === 'supported' ? this.gpu.count : null,
      gpu_driver_version: gpuStatus === 'supported' ? this.gpu.driver : null,
      has_load_average: this.loadAverage,
    };
  }
}
