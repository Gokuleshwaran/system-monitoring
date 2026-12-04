// What the platform collectors hand to the normalizer (E4-7): raw readings in the host's own units. Cumulative
// counters stay cumulative here; turning them into rates (and handling the first sample and counter resets) is
// the normalizer's job, so every platform shares one implementation. No type here can carry a command line,
// environment, user name or path.

/** Cumulative CPU time counters, in any consistent unit (ticks, 100 ns, ...). `total` includes `idle`. */
export interface RawCpu {
  readonly user: number;
  readonly system: number;
  readonly idle: number;
  readonly total: number;
  /** 1-minute load average. Linux only; absent or null elsewhere. */
  readonly loadAvg1?: number | null;
}

export interface RawMemory {
  readonly totalBytes: number;
  /** Memory available to applications. Used = total - available. */
  readonly availableBytes: number;
  readonly swapUsedBytes?: number | null;
}

/** Cumulative bytes through all network interfaces. */
export interface RawNetTotals {
  readonly rxBytes: number;
  readonly txBytes: number;
}

/** Cumulative bytes read from and written to all disks. */
export interface RawDiskIo {
  readonly readBytes: number;
  readonly writeBytes: number;
}

export interface RawVolume {
  readonly device: string;
  readonly usedBytes: number;
  readonly totalBytes: number;
  /** Cumulative I/O of this device, when known. */
  readonly readBytes?: number | null;
  readonly writeBytes?: number | null;
}

export interface RawNic {
  readonly device: string;
  readonly rxBytes: number;
  readonly txBytes: number;
}

export interface RawGpuDevice {
  readonly device: string;
  readonly utilPct?: number | null;
  readonly memUsedBytes?: number | null;
  readonly tempC?: number | null;
  readonly powerW?: number | null;
}

export interface RawGpu {
  readonly vendor: string;
  readonly driverVersion?: string | null;
  readonly devices: readonly RawGpuDevice[];
}

/**
 * One process as a collector sees it (E4-14, E4-15). Only these fields exist, so a command line, environment,
 * user name or path cannot be carried by the type. CPU time is cumulative.
 */
export interface RawProcess {
  readonly pid: number;
  readonly name: string;
  /** Cumulative CPU time (user + system) in seconds, or null when the host does not report it. */
  readonly cpuSeconds: number | null;
  readonly memBytes: number | null;
  /** Process start, UTC milliseconds. Together with the pid it identifies the process (pids are reused). */
  readonly startedAtMs: number | null;
}
