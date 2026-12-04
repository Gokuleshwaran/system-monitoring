// The complete allow-list of external programs the agent may run (docs/agent/collector-approach.md, section 6,
// approved 2026-12-04). Every entry has an absolute path, fixed arguments and a timeout. Nothing from a
// payload, a config file or the environment is ever placed in a path or argument list. A test fails if a
// source file uses `child_process` anywhere else.
import { join } from 'node:path';

export interface AllowedCommand {
  readonly id: 'powershell' | 'nvidia-smi' | 'netstat' | 'fsutil';
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

/** `%SystemRoot%\System32`, from the process environment with the standard fallback. */
function system32(): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
}

export const POWERSHELL_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  '-',
] as const;

export const NVIDIA_SMI_QUERY_ARGS = [
  '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,driver_version',
  '--format=csv,noheader,nounits',
] as const;

export function powershellCommand(): AllowedCommand {
  return {
    id: 'powershell',
    executable: join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: POWERSHELL_ARGS,
    timeoutMs: 10_000,
  };
}

export function netstatCommand(): AllowedCommand {
  return {
    id: 'netstat',
    executable: join(system32(), 'netstat.exe'),
    args: ['-e'],
    timeoutMs: 5_000,
  };
}

/** Linux system directories searched, in order, for `nvidia-smi` (no PATH lookup). */
export const LINUX_NVIDIA_SMI_PATHS = [
  '/usr/bin/nvidia-smi',
  '/usr/local/bin/nvidia-smi',
  '/bin/nvidia-smi',
] as const;

export function windowsNvidiaSmiPath(): string {
  return join(system32(), 'nvidia-smi.exe');
}
