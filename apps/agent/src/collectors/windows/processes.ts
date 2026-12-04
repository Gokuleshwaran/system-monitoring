// Windows process collectors (E4-15), from fixed queries in the persistent PowerShell host. A query returns
// only the pid, the process name (not its path), CPU seconds, working set and, for the inventory, the start
// time: never the command line, environment, owner or executable path. A value that a protected process
// refuses to give is empty and becomes null, never 0.
//
// The queries build one tab-separated text table instead of objects: measured on a 330-process host this
// costs 62 ms of CPU per call (119 ms with start times) against 184 ms for object output, which is what keeps
// the host inside the Windows overhead budget.
import type { RawProcess } from '../../normalize/raw.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import type { HostRunner } from './disk-network.js';
import type { HostScript } from './powershell-host.js';

// Both scripts are single lines; `t is a tab and `n a newline inside PowerShell double quotes.
const ROW_START =
  "$o = [System.Text.StringBuilder]::new(); foreach ($p in [System.Diagnostics.Process]::GetProcesses()) { $c = ''; $s = ''; ";
const CPU = 'try { $c = $p.TotalProcessorTime.TotalSeconds } catch { }; ';
const START =
  "try { $s = $p.StartTime.ToUniversalTime().ToString('o') } catch { }; ";
const ROW_END =
  '[void]$o.Append($p.Id).Append("`t").Append($p.ProcessName.Replace("`t", \' \')).Append("`t").Append($c).Append("`t").Append($p.WorkingSet64).Append("`t").Append($s).Append("`n") }; $o.ToString()';

/** Top-process query: no start time (the top list does not carry one). */
export const PROCESS_TOP_SCRIPT: HostScript = {
  id: 'process-top',
  body: ROW_START + CPU + ROW_END,
};

/** Inventory query: adds the start time, which together with the pid identifies a process. */
export const PROCESS_INVENTORY_SCRIPT: HostScript = {
  id: 'process-inventory',
  body: ROW_START + CPU + START + ROW_END,
};

const finite = (text: string | undefined): number | null => {
  if (text === undefined || text === '') return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

/**
 * Parses the host's text table: `pid, name, cpu seconds, working set, start` separated by tabs. Rows that do
 * not parse (including the idle process, pid 0) are skipped. `null` when the output is not a process table.
 */
export function parseProcessTable(output: unknown): RawProcess[] | null {
  if (typeof output !== 'string') return null;
  const lines = output.split('\n').filter((line) => line.trim() !== '');
  const processes: RawProcess[] = [];
  let shapedRows = 0;
  for (const line of lines) {
    const [id, name, cpu, workingSet, start] = line.split('\t');
    if (workingSet === undefined || !/^\d+$/.test(id ?? '')) continue;
    shapedRows += 1;
    const pid = Number(id);
    if (pid < 1 || name === undefined || name === '') continue;
    const started = start ? Date.parse(start) : Number.NaN;
    processes.push({
      pid,
      name,
      cpuSeconds: finite(cpu),
      memBytes: finite(workingSet),
      startedAtMs: Number.isNaN(started) ? null : started,
    });
  }
  if (lines.length > 0 && shapedRows === 0) return null;
  return processes;
}

function collector(
  id: string,
  group: 'top_processes' | 'inventory',
  host: HostRunner,
  script: HostScript,
): Collector<readonly RawProcess[]> {
  return {
    id,
    group,
    async collect() {
      const result = await host.run(script);
      if (!result.ok) return unavailable(result.reason);
      const processes = parseProcessTable(result.json);
      return processes === null
        ? unavailable('error', 'unexpected process table')
        : ok(processes);
    },
  };
}

export function createTopProcessesCollector(
  host: HostRunner,
): Collector<readonly RawProcess[]> {
  return collector(
    'windows.processes_top',
    'top_processes',
    host,
    PROCESS_TOP_SCRIPT,
  );
}

export function createProcessInventoryCollector(
  host: HostRunner,
): Collector<readonly RawProcess[]> {
  return collector(
    'windows.processes_inventory',
    'inventory',
    host,
    PROCESS_INVENTORY_SCRIPT,
  );
}
