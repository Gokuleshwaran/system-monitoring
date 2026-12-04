// Linux process collectors (E4-14). They read `/proc/<pid>/stat` (name, CPU time, start time) and the
// `VmRSS` line of `/proc/<pid>/status`, and nothing else: never `cmdline`, `environ`, `exe`, `cwd`, a user id
// or any path. The same scan feeds the top-process list (5 s) and the full inventory (30 s).
import { readdir } from 'node:fs/promises';
import type { RawProcess } from '../../normalize/raw.js';
import { classifyReadError } from '../read-error.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import type { ReadText } from '../values.js';
import { readProcFile } from './cpu-memory.js';

/** `USER_HZ`: the unit of CPU and start times in `/proc` (100 on every Linux architecture's user ABI). */
export const CLOCK_TICKS_PER_SECOND = 100;

export type ListPids = () => Promise<string[]>;

const realListPids: ListPids = () => readdir('/proc');

/** Parses `/proc/<pid>/stat`. The name is in parentheses and may itself contain spaces and parentheses. */
export function parseProcessStat(text: string): {
  pid: number;
  name: string;
  cpuSeconds: number;
  startTicks: number;
} | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close <= open) return null;
  const pid = Number(text.slice(0, open).trim());
  const name = text.slice(open + 1, close);
  // After the name: state is field 3, utime 14, stime 15, starttime 22 (counting from 1).
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTicks = Number(rest[19]);
  if (
    !Number.isInteger(pid) ||
    pid < 1 ||
    name === '' ||
    ![utime, stime, startTicks].every((n) => Number.isInteger(n) && n >= 0)
  ) {
    return null;
  }
  return {
    pid,
    name,
    cpuSeconds: (utime + stime) / CLOCK_TICKS_PER_SECOND,
    startTicks,
  };
}

/** Resident memory in bytes from the `VmRSS` line, or null (kernel threads have none). */
export function parseVmRss(text: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s*kB\s*$/m.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]) * 1024;
}

/** The boot time in seconds since the epoch (`btime` in `/proc/stat`), or null. */
export function parseBootTime(text: string): number | null {
  const match = /^btime\s+(\d+)\s*$/m.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

const BATCH = 32;

/** Reads every process. Processes that vanish or cannot be read are skipped, not reported as zero. */
export async function scanProcesses(
  read: ReadText,
  listPids: ListPids,
): Promise<RawProcess[] | 'denied' | 'unsupported' | 'error'> {
  let names: string[];
  try {
    names = await listPids();
  } catch (error) {
    const reason = classifyReadError(error);
    return reason === 'permission_denied'
      ? 'denied'
      : reason === 'unsupported'
        ? 'unsupported'
        : 'error';
  }
  const pids = names.filter((name) => /^\d+$/.test(name));
  if (pids.length === 0) return 'error';

  let bootTime: number | null = null;
  try {
    bootTime = parseBootTime(await read('/proc/stat'));
  } catch {
    bootTime = null;
  }

  const processes: RawProcess[] = [];
  let unreadable = 0;
  for (let i = 0; i < pids.length; i += BATCH) {
    const results = await Promise.all(
      pids.slice(i, i + BATCH).map(async (pid): Promise<RawProcess | null> => {
        try {
          const stat = parseProcessStat(await read(`/proc/${pid}/stat`));
          if (stat === null) return null;
          let memBytes: number | null = null;
          try {
            memBytes = parseVmRss(await read(`/proc/${pid}/status`));
          } catch {
            memBytes = null;
          }
          return {
            pid: stat.pid,
            name: stat.name,
            cpuSeconds: stat.cpuSeconds,
            memBytes,
            startedAtMs:
              bootTime === null
                ? null
                : Math.round(
                    (bootTime + stat.startTicks / CLOCK_TICKS_PER_SECOND) *
                      1000,
                  ),
          };
        } catch {
          // The process ended, or its entry is not readable (hidepid); neither is an error of the agent.
          unreadable += 1;
          return null;
        }
      }),
    );
    for (const result of results) if (result) processes.push(result);
  }
  if (processes.length === 0) return unreadable > 0 ? 'denied' : 'error';
  return processes;
}

function collector(
  id: string,
  group: 'top_processes' | 'inventory',
  read: ReadText,
  listPids: ListPids,
): Collector<readonly RawProcess[]> {
  return {
    id,
    group,
    async collect() {
      const result = await scanProcesses(read, listPids);
      if (result === 'denied') return unavailable('permission_denied');
      if (result === 'unsupported') return unavailable('unsupported');
      if (result === 'error')
        return unavailable('error', 'no readable processes');
      return ok(result);
    },
  };
}

export function createTopProcessesCollector(
  read: ReadText = readProcFile,
  listPids: ListPids = realListPids,
): Collector<readonly RawProcess[]> {
  return collector('linux.processes_top', 'top_processes', read, listPids);
}

export function createProcessInventoryCollector(
  read: ReadText = readProcFile,
  listPids: ListPids = realListPids,
): Collector<readonly RawProcess[]> {
  return collector('linux.processes_inventory', 'inventory', read, listPids);
}
