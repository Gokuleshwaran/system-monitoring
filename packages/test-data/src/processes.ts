// Seeded process lists (E11-2). Process names are generic program names; no user, path or command line exists.
import type { MachineProfile } from './machines.js';
import { MODEL_EPOCH_MS } from './metrics.js';
import { createRng, hashSeed, unitAt } from './prng.js';

interface TopRow {
  pid: number;
  name: string;
  cpu_pct: number;
  mem_bytes: number;
}
export interface TopSnapshotData {
  sample_time: string;
  by_cpu: TopRow[];
  by_memory: TopRow[];
}
export interface InventoryProcessData extends TopRow {
  started_at: string;
}

const LINUX_NAMES = [
  'systemd',
  'sshd',
  'cron',
  'rsyslogd',
  'dbus-daemon',
  'nginx',
  'postgres',
  'node',
  'python3',
  'containerd',
] as const;
const WINDOWS_NAMES = [
  'System',
  'svchost.exe',
  'explorer.exe',
  'services.exe',
  'lsass.exe',
  'chrome.exe',
  'node.exe',
  'sqlservr.exe',
  'MsMpEng.exe',
] as const;

interface Proc {
  pid: number;
  name: string;
  cpuWeight: number;
  memBytes: number;
  startedAt: number;
}

/** The fixed process table of a machine (the same on every call). */
function table(machine: MachineProfile, size: number): Proc[] {
  const rng = createRng(hashSeed('procs', machine.seed));
  const names = machine.osFamily === 'windows' ? WINDOWS_NAMES : LINUX_NAMES;
  return Array.from({ length: size }, (_, i) => ({
    pid: 100 + i * 3 + rng.int(0, 2),
    name:
      i < names.length
        ? (names[i] as string)
        : `sim-task-${String(i).padStart(3, '0')}`,
    cpuWeight: rng.next() ** 3,
    memBytes: Math.floor(rng.between(2, 600) * 1024 * 1024),
    startedAt: MODEL_EPOCH_MS + rng.int(0, 30 * 86_400_000),
  }));
}

/** A top list snapshot: `topN` by CPU and by memory at the time. */
export function topSnapshot(
  machine: MachineProfile,
  timeMs: number,
  topN = 20,
): TopSnapshotData {
  const procs = table(machine, 80);
  const total =
    Math.min(100, machine.baseline.cpuPct) *
    Math.max(1, machine.cpuLogicalCores / 4);
  const weights = procs.map(
    (p) => p.cpuWeight * (0.7 + 0.6 * unitAt(machine.seed, timeMs + p.pid)),
  );
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const rows = procs.map((p, i) => ({
    pid: p.pid,
    name: p.name,
    cpu_pct: Math.round(((total * (weights[i] as number)) / sum) * 10) / 10,
    mem_bytes: p.memBytes,
  }));
  return {
    sample_time: new Date(timeMs).toISOString(),
    by_cpu: [...rows].sort((a, b) => b.cpu_pct - a.cpu_pct).slice(0, topN),
    by_memory: [...rows]
      .sort((a, b) => b.mem_bytes - a.mem_bytes)
      .slice(0, topN),
  };
}

/** The full list of `count` processes. */
export function processInventory(
  machine: MachineProfile,
  timeMs: number,
  count = 120,
): InventoryProcessData[] {
  const snapshot = topSnapshot(machine, timeMs, 50);
  const byPid = new Map(snapshot.by_cpu.map((p) => [p.pid, p.cpu_pct]));
  return table(machine, count).map((p) => ({
    pid: p.pid,
    name: p.name,
    cpu_pct: byPid.get(p.pid) ?? 0,
    mem_bytes: p.memBytes,
    started_at: new Date(p.startedAt).toISOString(),
  }));
}
