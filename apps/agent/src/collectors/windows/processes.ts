// Windows process collectors (E4-15), from one fixed query in the persistent PowerShell host. The query
// returns only the pid, the process name (not its path), CPU seconds, working set and start time: never the
// command line, environment, owner or executable path. A start time that a protected process refuses to give
// is null; so is CPU time. Neither is ever replaced by 0.
import type { RawProcess } from '../../normalize/raw.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import type { HostRunner } from './disk-network.js';
import type { HostScript } from './powershell-host.js';

export const PROCESS_LIST_SCRIPT: HostScript = {
  id: 'process-list',
  body:
    'Get-Process | Where-Object { $_.Id -gt 0 } | ForEach-Object { ' +
    "$s = $null; try { $s = $_.StartTime.ToUniversalTime().ToString('o') } catch { }; " +
    '@{ Id = $_.Id; Name = $_.ProcessName; Cpu = $_.CPU; WorkingSet = $_.WorkingSet64; Start = $s } }',
};

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;

/** Parses the host output (one object or a list). `null` for output that is not a process list. */
export function parseProcessList(json: unknown): RawProcess[] | null {
  if (json !== null && typeof json !== 'object') return null;
  const rows = Array.isArray(json) ? json : json === null ? [] : [json];
  const processes: RawProcess[] = [];
  let looksLikeProcesses = false;
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const { Id, Name, Cpu, WorkingSet, Start } = row as Record<string, unknown>;
    if ('Id' in row && 'Name' in row) looksLikeProcesses = true;
    if (
      typeof Id !== 'number' ||
      !Number.isInteger(Id) ||
      Id < 1 ||
      typeof Name !== 'string' ||
      Name === ''
    ) {
      continue;
    }
    const started = typeof Start === 'string' ? Date.parse(Start) : Number.NaN;
    processes.push({
      pid: Id,
      name: Name,
      cpuSeconds: finite(Cpu),
      memBytes: finite(WorkingSet),
      startedAtMs: Number.isNaN(started) ? null : started,
    });
  }
  if (rows.length > 0 && !looksLikeProcesses) return null;
  return processes.length === 0 && rows.length > 0 ? null : processes;
}

function collector(
  id: string,
  group: 'top_processes' | 'inventory',
  host: HostRunner,
): Collector<readonly RawProcess[]> {
  return {
    id,
    group,
    async collect() {
      const result = await host.run(PROCESS_LIST_SCRIPT);
      if (!result.ok) return unavailable(result.reason);
      const processes = parseProcessList(result.json);
      return processes === null
        ? unavailable('error', 'unexpected process list output')
        : ok(processes);
    },
  };
}

export function createTopProcessesCollector(
  host: HostRunner,
): Collector<readonly RawProcess[]> {
  return collector('windows.processes_top', 'top_processes', host);
}

export function createProcessInventoryCollector(
  host: HostRunner,
): Collector<readonly RawProcess[]> {
  return collector('windows.processes_inventory', 'inventory', host);
}
