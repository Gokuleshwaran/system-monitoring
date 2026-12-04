// Pure parsers for Linux `/proc` text (E4-9: CPU, memory, system details). They take text and return
// values or `null` for anything that does not look right; they never throw and never invent a number.
import type { RawCpu, RawMemory } from '../../normalize/raw.js';
import type { HostMetadata } from '../values.js';

const KIB = 1024;

function toNumber(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * The aggregate `cpu` line of `/proc/stat`. user includes nice; system includes irq and softirq; idle
 * includes iowait; total adds steal. Guest time is already part of user and is not added again.
 */
export function parseProcStat(text: string): RawCpu | null {
  const line = text.split('\n').find((candidate) => /^cpu\s/.test(candidate));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(toNumber);
  if (fields.length < 4 || fields.slice(0, 4).some((f) => f === null)) {
    return null;
  }
  const [user, nice, system, idle, iowait, irq, softirq, steal] = fields.map(
    (field) => field ?? 0,
  );
  const parts = {
    user: (user ?? 0) + (nice ?? 0),
    system: (system ?? 0) + (irq ?? 0) + (softirq ?? 0),
    idle: (idle ?? 0) + (iowait ?? 0),
    steal: steal ?? 0,
  };
  return {
    user: parts.user,
    system: parts.system,
    idle: parts.idle,
    total: parts.user + parts.system + parts.idle + parts.steal,
  };
}

/** The 1-minute load average from `/proc/loadavg`, or `null`. */
export function parseLoadAvg(text: string): number | null {
  const first = text.trim().split(/\s+/)[0];
  if (first === undefined || !/^\d+(\.\d+)?$/.test(first)) return null;
  return Number(first);
}

function meminfoKib(text: string, key: string): number | null {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB\\s*$`, 'm').exec(text);
  const value = toNumber(match?.[1]);
  return value === null ? null : value * KIB;
}

/**
 * `/proc/meminfo`. Available memory is `MemAvailable`; on kernels without it, free + buffers + cached is
 * used (the standard estimate). Swap used is total minus free swap, or `null` when there is no swap data.
 */
export function parseMeminfo(text: string): RawMemory | null {
  const totalBytes = meminfoKib(text, 'MemTotal');
  if (totalBytes === null || totalBytes === 0) return null;
  let availableBytes = meminfoKib(text, 'MemAvailable');
  if (availableBytes === null) {
    const free = meminfoKib(text, 'MemFree');
    if (free === null) return null;
    availableBytes =
      free +
      (meminfoKib(text, 'Buffers') ?? 0) +
      (meminfoKib(text, 'Cached') ?? 0);
  }
  const swapTotal = meminfoKib(text, 'SwapTotal');
  const swapFree = meminfoKib(text, 'SwapFree');
  const swapUsedBytes =
    swapTotal !== null && swapFree !== null && swapFree <= swapTotal
      ? swapTotal - swapFree
      : null;
  return { totalBytes, availableBytes, swapUsedBytes };
}

/** Logical core count, model name and the hypervisor flag from `/proc/cpuinfo`. */
export function parseCpuInfo(
  text: string,
): Pick<HostMetadata, 'cpu_model' | 'cpu_logical_cores' | 'is_vm'> {
  const cores = (text.match(/^processor\s*:/gm) ?? []).length;
  const model = /^model name\s*:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const flags = /^flags\s*:\s*(.+)$/m.exec(text)?.[1];
  return {
    ...(model ? { cpu_model: model.slice(0, 256) } : {}),
    ...(cores > 0 ? { cpu_logical_cores: cores } : {}),
    ...(flags === undefined
      ? {}
      : { is_vm: flags.split(/\s+/).includes('hypervisor') }),
  };
}

/** `PRETTY_NAME` from `/etc/os-release`. */
export function parseOsRelease(text: string): string | null {
  const match = /^PRETTY_NAME=(?:"([^"]*)"|(\S*))\s*$/m.exec(text);
  const value = (match?.[1] ?? match?.[2] ?? '').trim();
  return value === '' ? null : value.slice(0, 128);
}
