// Linux CPU, memory and system-detail collectors (E4-9). They read `/proc` through an injected reader (the
// real file system in production, fixtures in tests) and return values or an explicit unavailable result:
// a denied read is `permission_denied`, a missing file is `unsupported`, anything unparsable is `error`.
import { readFile } from 'node:fs/promises';
import { arch, hostname } from 'node:os';
import type { RawCpu, RawMemory } from '../../normalize/raw.js';
import { classifyReadError } from '../read-error.js';
import { ok, unavailable } from '../types.js';
import type { Collector, CollectorResult } from '../types.js';
import type { HostMetadata, ReadText } from '../values.js';
import {
  parseCpuInfo,
  parseLoadAvg,
  parseMeminfo,
  parseOsRelease,
  parseProcStat,
} from './proc-parsers.js';

export const readProcFile: ReadText = (path) => readFile(path, 'utf8');

async function readOrUnavailable(
  read: ReadText,
  path: string,
): Promise<{ text: string } | CollectorResult<never>> {
  try {
    return { text: await read(path) };
  } catch (error) {
    return unavailable(classifyReadError(error));
  }
}

const isUnavailable = (
  value: { text: string } | CollectorResult<never>,
): value is CollectorResult<never> => 'status' in value;

export function createCpuCollector(
  read: ReadText = readProcFile,
): Collector<RawCpu> {
  return {
    id: 'linux.cpu',
    group: 'fast',
    async collect() {
      const stat = await readOrUnavailable(read, '/proc/stat');
      if (isUnavailable(stat)) return stat;
      const cpu = parseProcStat(stat.text);
      if (cpu === null) return unavailable('error', 'unexpected /proc/stat');
      // The load average is optional: if it cannot be read the CPU reading is still good and the load is null.
      const load = await readOrUnavailable(read, '/proc/loadavg');
      const loadAvg1 = isUnavailable(load) ? null : parseLoadAvg(load.text);
      return ok({ ...cpu, loadAvg1 });
    },
  };
}

export function createMemoryCollector(
  read: ReadText = readProcFile,
): Collector<RawMemory> {
  return {
    id: 'linux.memory',
    group: 'fast',
    async collect() {
      const meminfo = await readOrUnavailable(read, '/proc/meminfo');
      if (isUnavailable(meminfo)) return meminfo;
      const memory = parseMeminfo(meminfo.text);
      return memory === null
        ? unavailable('error', 'unexpected /proc/meminfo')
        : ok(memory);
    },
  };
}

/** Host details, read once at start and again when the heartbeat asks. Missing pieces are left out. */
export function createSystemCollector(
  read: ReadText = readProcFile,
  host: {
    hostname: () => string | Promise<string>;
    arch: () => string;
  } = { hostname, arch },
): Collector<HostMetadata> {
  return {
    id: 'linux.system',
    group: 'system',
    async collect() {
      const metadata: { -readonly [K in keyof HostMetadata]: HostMetadata[K] } =
        { arch: host.arch() };
      try {
        const name = (await host.hostname()).trim();
        if (name.length > 0) metadata.hostname = name.slice(0, 253);
      } catch {
        // The host name is optional detail; a read that fails leaves it out.
      }

      const cpuinfo = await readOrUnavailable(read, '/proc/cpuinfo');
      if (!isUnavailable(cpuinfo))
        Object.assign(metadata, parseCpuInfo(cpuinfo.text));

      const meminfo = await readOrUnavailable(read, '/proc/meminfo');
      if (!isUnavailable(meminfo)) {
        const memory = parseMeminfo(meminfo.text);
        if (memory) metadata.ram_total_bytes = memory.totalBytes;
      }

      const release = await readOrUnavailable(read, '/etc/os-release');
      if (!isUnavailable(release)) {
        const version = parseOsRelease(release.text);
        if (version) metadata.os_version = version;
      }
      return ok(metadata);
    },
  };
}
