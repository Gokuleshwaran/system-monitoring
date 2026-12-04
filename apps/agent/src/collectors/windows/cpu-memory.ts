// Windows CPU, memory and system-detail collectors (E4-10). They use `node:os` only: no PowerShell and no
// child process, so the 2 s cadence stays cheap (measured in docs/agent/collector-approach.md). Windows has no
// load average and `node:os` reports no swap, so those stay null (unavailable, never 0).
import {
  arch,
  availableParallelism,
  cpus,
  freemem,
  hostname,
  release,
  totalmem,
  version,
} from 'node:os';
import type { CpuInfo } from 'node:os';
import type { RawCpu, RawMemory } from '../../normalize/raw.js';
import { classifyReadError } from '../read-error.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import type { HostMetadata } from '../values.js';

/** The parts of `node:os` the collectors use, so tests can supply any host. */
export interface OsSource {
  cpus(): readonly Pick<CpuInfo, 'model' | 'times'>[];
  totalmem(): number;
  freemem(): number;
  hostname(): string;
  arch(): string;
  version(): string;
  release(): string;
  availableParallelism(): number;
}

export const nodeOs: OsSource = {
  cpus,
  totalmem,
  freemem,
  hostname,
  arch,
  version,
  release,
  availableParallelism,
};

const isCount = (value: number): boolean =>
  Number.isFinite(value) && value >= 0;

export function createCpuCollector(os: OsSource = nodeOs): Collector<RawCpu> {
  return {
    id: 'windows.cpu',
    group: 'fast',
    async collect() {
      try {
        const list = os.cpus();
        if (list.length === 0) return unavailable('error', 'no CPU times');
        let user = 0;
        let system = 0;
        let idle = 0;
        for (const cpu of list) {
          const { user: u, nice, sys, idle: i, irq } = cpu.times;
          if (![u, nice, sys, i, irq].every(isCount)) {
            return unavailable('error', 'invalid CPU times');
          }
          user += u + nice;
          system += sys + irq;
          idle += i;
        }
        // Milliseconds summed over all logical CPUs; only ratios of deltas are used.
        return ok({ user, system, idle, total: user + system + idle });
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
    },
  };
}

export function createMemoryCollector(
  os: OsSource = nodeOs,
): Collector<RawMemory> {
  return {
    id: 'windows.memory',
    group: 'fast',
    async collect() {
      try {
        const totalBytes = os.totalmem();
        // On Windows `freemem` is the physical memory available to applications.
        const availableBytes = os.freemem();
        if (!(totalBytes > 0) || !isCount(availableBytes)) {
          return unavailable('error', 'invalid memory totals');
        }
        return ok({ totalBytes, availableBytes, swapUsedBytes: null });
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
    },
  };
}

export function createSystemCollector(
  os: OsSource = nodeOs,
): Collector<HostMetadata> {
  return {
    id: 'windows.system',
    group: 'system',
    async collect() {
      try {
        const metadata: {
          -readonly [K in keyof HostMetadata]: HostMetadata[K];
        } = { arch: os.arch() };
        const name = os.hostname();
        if (name.length > 0) metadata.hostname = name.slice(0, 253);
        const text = `${os.version()} ${os.release()}`.trim();
        if (text.length > 0) metadata.os_version = text.slice(0, 128);
        const model = os.cpus()[0]?.model.trim();
        if (model) metadata.cpu_model = model.slice(0, 256);
        const cores = os.availableParallelism();
        if (Number.isInteger(cores) && cores >= 1) {
          metadata.cpu_logical_cores = cores;
        }
        const memory = os.totalmem();
        if (memory >= 1) metadata.ram_total_bytes = Math.round(memory);
        // `is_vm` stays absent: no cheap, reliable source here, and absent means unknown.
        return ok(metadata);
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
    },
  };
}
