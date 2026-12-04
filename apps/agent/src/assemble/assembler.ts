// The sample assembler (E4-16): takes the results of each collector group, runs them through the normalizers
// and hands finished, contract-valid output to the sink (the queue, in E5). It also keeps the capability
// summary the heartbeat reports. Nothing here talks to the network or the disk.
//
// Collectors are identified by role, the part of the id after the platform prefix (`linux.cpu` is `cpu`).
// Per-device and slow samples share two readings across groups: the slow sample uses the latest volumes
// (collected every device interval) and the device samples use the latest GPU reading (every slow interval).
import type {
  DeviceSample,
  FastSample,
  InventoryProcess,
  SlowSample,
  TopSnapshot,
} from '@smd/api-contracts';
import type {
  CollectorResult,
  UnavailableReason,
} from '../collectors/types.js';
import { unavailable } from '../collectors/types.js';
import type { HostMetadata } from '../collectors/values.js';
import type { Logger } from '../logging/types.js';
import { CapabilityTracker } from '../normalize/capabilities.js';
import { Normalizer } from '../normalize/normalizer.js';
import { ProcessNormalizer } from '../normalize/processes.js';
import type {
  RawCpu,
  RawDiskIo,
  RawGpu,
  RawMemory,
  RawNetTotals,
  RawNic,
  RawProcess,
  RawVolume,
} from '../normalize/raw.js';
import type { GroupResult } from '../scheduler/collector-tasks.js';

export type Assembled =
  | { readonly kind: 'fast'; readonly sample: FastSample }
  | { readonly kind: 'slow'; readonly sample: SlowSample }
  | { readonly kind: 'devices'; readonly samples: DeviceSample[] }
  | { readonly kind: 'top'; readonly snapshot: TopSnapshot }
  | {
      readonly kind: 'inventory';
      readonly capturedAt: Date;
      readonly processes: InventoryProcess[];
    }
  | { readonly kind: 'system'; readonly metadata: HostMetadata };

/** The collector roles the assembler understands. Every collector id must end in one of them. */
export const COLLECTOR_ROLES = [
  'cpu',
  'memory',
  'net',
  'disk_io',
  'volumes',
  'nics',
  'gpu',
  'processes_top',
  'processes_inventory',
  'system',
] as const;
export type CollectorRole = (typeof COLLECTOR_ROLES)[number];

export function roleOf(collectorId: string): string {
  return collectorId.slice(collectorId.indexOf('.') + 1);
}

const NOT_YET = unavailable('error', 'not collected yet');

export interface AssemblerOptions {
  readonly logger: Logger;
  readonly emit: (output: Assembled) => void;
  /** The configured top-N, read at each snapshot. */
  readonly getTopN: () => number;
}

export class SampleAssembler {
  readonly capabilities = new CapabilityTracker();
  readonly normalizer: Normalizer;
  private readonly topProcesses: ProcessNormalizer;
  private readonly inventoryProcesses: ProcessNormalizer;
  private latestVolumes: CollectorResult<readonly RawVolume[]> = NOT_YET;
  private latestGpu: CollectorResult<RawGpu> = NOT_YET;
  private hostMetadata: HostMetadata | undefined;
  private readonly counts = new Map<
    string,
    Record<UnavailableReason | 'ok', number>
  >();

  constructor(private readonly options: AssemblerOptions) {
    this.normalizer = new Normalizer(options.logger);
    this.topProcesses = new ProcessNormalizer(options.logger);
    this.inventoryProcesses = new ProcessNormalizer(options.logger);
  }

  /** The host details from the `system` collector, once it has run. */
  get hostInfo(): HostMetadata | undefined {
    return this.hostMetadata;
  }

  // The role decides the type: each collector id maps to exactly one raw type (checked by the adapter test).
  private pick<T>(
    group: GroupResult,
    role: CollectorRole,
  ): CollectorResult<T> | undefined {
    for (const [id, result] of group.results) {
      if (roleOf(id) === role) return result as CollectorResult<T>;
    }
    return undefined;
  }

  private need<T>(group: GroupResult, role: CollectorRole): CollectorResult<T> {
    return this.pick<T>(group, role) ?? unavailable('unsupported');
  }

  /** How often each role returned a value and each kind of "unavailable", for diagnostics and the smoke run. */
  resultCounts(): Record<string, Record<UnavailableReason | 'ok', number>> {
    return Object.fromEntries(this.counts);
  }

  private count(role: string, result: CollectorResult<unknown>): void {
    const entry = this.counts.get(role) ?? {
      ok: 0,
      unsupported: 0,
      permission_denied: 0,
      error: 0,
    };
    entry[result.status === 'ok' ? 'ok' : result.reason] += 1;
    this.counts.set(role, entry);
  }

  handle(group: GroupResult): void {
    for (const [id, result] of group.results) this.count(roleOf(id), result);
    switch (group.group) {
      case 'fast':
        return this.fast(group);
      case 'slow':
        return this.slow(group);
      case 'devices':
        return this.devices(group);
      case 'top_processes':
        return this.top(group);
      case 'inventory':
        return this.inventory(group);
      case 'system':
        return this.onSystem(group);
    }
  }

  private fast(group: GroupResult): void {
    const cpu = this.need<RawCpu>(group, 'cpu');
    const memory = this.need<RawMemory>(group, 'memory');
    this.capabilities.recordCpu(cpu);
    this.capabilities.record('memory', memory);
    const sample = this.normalizer.fast(
      group.sampleTime,
      { cpu, memory },
      group.monotonicMs,
    );
    if (sample) this.options.emit({ kind: 'fast', sample });
  }

  private slow(group: GroupResult): void {
    const gpu = this.need<RawGpu>(group, 'gpu');
    const diskIo = this.need<RawDiskIo>(group, 'disk_io');
    const net = this.need<RawNetTotals>(group, 'net');
    this.capabilities.recordGpu(gpu);
    this.capabilities.record('disk', diskIo);
    this.capabilities.record('network', net);
    this.latestGpu = gpu;
    const sample = this.normalizer.slow(
      group.sampleTime,
      { gpu, diskIo, volumes: this.latestVolumes, net },
      group.monotonicMs,
    );
    if (sample) this.options.emit({ kind: 'slow', sample });
  }

  private devices(group: GroupResult): void {
    const volumes = this.need<readonly RawVolume[]>(group, 'volumes');
    const nics = this.need<readonly RawNic[]>(group, 'nics');
    this.capabilities.record('disk', volumes);
    this.capabilities.record('network', nics);
    this.latestVolumes = volumes;
    const samples = this.normalizer.devices(
      group.sampleTime,
      { volumes, nics, gpus: this.latestGpu },
      group.monotonicMs,
    );
    if (samples.length > 0) this.options.emit({ kind: 'devices', samples });
  }

  private top(group: GroupResult): void {
    const list = this.need<readonly RawProcess[]>(group, 'processes_top');
    this.capabilities.record('processes', list);
    const snapshot = this.topProcesses.top(
      group.sampleTime,
      list,
      this.options.getTopN(),
      group.monotonicMs,
    );
    if (snapshot) this.options.emit({ kind: 'top', snapshot });
  }

  private inventory(group: GroupResult): void {
    const list = this.need<readonly RawProcess[]>(group, 'processes_inventory');
    const processes = this.inventoryProcesses.inventory(
      group.sampleTime,
      list,
      group.monotonicMs,
    );
    if (processes) {
      this.options.emit({
        kind: 'inventory',
        capturedAt: group.sampleTime,
        processes,
      });
    }
  }

  private onSystem(group: GroupResult): void {
    const result = this.need<HostMetadata>(group, 'system');
    if (result.status !== 'ok') return;
    this.hostMetadata = result.value;
    this.options.emit({ kind: 'system', metadata: result.value });
  }
}
