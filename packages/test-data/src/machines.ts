// Seeded synthetic machines (E11-2). Invented host names, documentation-range addresses, "Example" hardware.
import { createRng, hashSeed } from './prng.js';
import { MAX_SYNTHETIC_IPS, syntheticIp } from './network.js';

export interface DiskProfile {
  readonly device: string;
  readonly totalBytes: number;
  /** Used share at the model epoch, in percent. */
  readonly initialUsedPct: number;
  /** Growth in percentage points per day, within a 40-day cycle so a disk never passes 90%. */
  readonly growthPctPerDay: number;
}

export interface GpuProfile {
  readonly device: string;
  readonly memTotalBytes: number;
}

export interface MachineProfile {
  readonly index: number;
  readonly seed: number;
  readonly ip: string;
  readonly hostname: string;
  readonly osFamily: 'windows' | 'linux';
  readonly osVersion: string;
  readonly arch: 'x86_64' | 'aarch64';
  readonly cpuModel: string;
  readonly cpuLogicalCores: number;
  readonly ramTotalBytes: number;
  readonly isVm: boolean;
  readonly gpu: GpuProfile | null;
  readonly disks: readonly DiskProfile[];
  readonly nics: readonly string[];
  /** Typical load of this machine, in percent or bytes per second. */
  readonly baseline: {
    readonly cpuPct: number;
    readonly memPct: number;
    readonly netBps: number;
    readonly diskBps: number;
  };
}

export interface GenerateMachinesOptions {
  readonly count: number;
  readonly seed: number;
  /** Share of machines with an NVIDIA-like GPU, 0 to 1. Default 0.1. */
  readonly gpuShare?: number;
  /** Share of Windows machines, 0 to 1. Default 0.3. */
  readonly windowsShare?: number;
}

const GIB = 1024 ** 3;
const LINUX_VERSIONS = ['Ubuntu 24.04', 'Ubuntu 22.04', 'Debian 12'] as const;
const WINDOWS_VERSIONS = ['11 23H2', 'Server 2022'] as const;
const CORES = [2, 4, 8, 16, 32] as const;
const RAM_GIB = [4, 8, 16, 32, 64] as const;

/** `count` machines, the same for the same seed. Throws above the number of documentation addresses. */
export function generateMachines(
  options: GenerateMachinesOptions,
): MachineProfile[] {
  const { count, seed } = options;
  if (!Number.isInteger(count) || count < 0 || count > MAX_SYNTHETIC_IPS) {
    throw new RangeError(
      `count must be an integer from 0 to ${MAX_SYNTHETIC_IPS}`,
    );
  }
  const gpuShare = options.gpuShare ?? 0.1;
  const windowsShare = options.windowsShare ?? 0.3;
  return Array.from({ length: count }, (_, index) =>
    machineAt(index, seed, gpuShare, windowsShare),
  );
}

function machineAt(
  index: number,
  seed: number,
  gpuShare: number,
  windowsShare: number,
): MachineProfile {
  const machineSeed = hashSeed('machine', seed, index);
  const rng = createRng(machineSeed);
  const osFamily = rng.chance(windowsShare) ? 'windows' : 'linux';
  const cores = rng.pick(CORES);
  const ramTotalBytes = rng.pick(RAM_GIB) * GIB;
  const isVm = rng.chance(0.6);
  const hasGpu = rng.chance(gpuShare);
  const diskCount = rng.int(1, 2);
  const disks: DiskProfile[] = Array.from({ length: diskCount }, (_, d) => ({
    device:
      osFamily === 'windows'
        ? `${d === 0 ? 'C' : 'D'}:`
        : d === 0
          ? '/'
          : '/data',
    totalBytes: rng.pick([128, 256, 512, 1024]) * GIB,
    initialUsedPct: Math.round(rng.between(15, 50)),
    growthPctPerDay: Math.round(rng.between(0, 1) * 100) / 100,
  }));
  return {
    index,
    seed: machineSeed,
    ip: syntheticIp(index),
    hostname: `sim-${osFamily}-${String(index + 1).padStart(3, '0')}`,
    osFamily,
    osVersion:
      osFamily === 'windows'
        ? rng.pick(WINDOWS_VERSIONS)
        : rng.pick(LINUX_VERSIONS),
    arch: osFamily === 'linux' && rng.chance(0.1) ? 'aarch64' : 'x86_64',
    cpuModel: `Example CPU ${cores}-core`,
    cpuLogicalCores: cores,
    ramTotalBytes,
    isVm,
    gpu: hasGpu
      ? { device: 'Example GPU 0', memTotalBytes: rng.pick([8, 12, 24]) * GIB }
      : null,
    disks,
    nics: [osFamily === 'windows' ? 'Ethernet' : 'eth0'],
    baseline: {
      cpuPct: Math.round(rng.between(8, 45)),
      memPct: Math.round(rng.between(25, 70)),
      netBps: Math.round(rng.between(20_000, 2_000_000)),
      diskBps: Math.round(rng.between(50_000, 5_000_000)),
    },
  };
}

/** The body fields of A1 enroll (without the token) for a machine. */
export function enrollFields(
  machine: MachineProfile,
  agentVersion = '0.0.0-sim',
) {
  return {
    reported_ip: machine.ip,
    agent_version: agentVersion,
    os_family: machine.osFamily,
    hostname: machine.hostname,
    os_version: machine.osVersion,
    arch: machine.arch,
    cpu_model: machine.cpuModel,
    cpu_logical_cores: machine.cpuLogicalCores,
    ram_total_bytes: machine.ramTotalBytes,
    is_vm: machine.isVm,
  };
}
