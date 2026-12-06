// The complete allow-list of external programs the agent may run (docs/agent/collector-approach.md, section 6,
// approved 2026-12-04). Every entry has an absolute path, fixed arguments and a timeout. Nothing from a
// payload, a config file or the environment is ever placed in a path or argument list. A test fails if a
// source file uses `child_process` anywhere else.
import { join } from 'node:path';

export interface AllowedCommand {
  readonly id:
    | 'powershell'
    | 'powershell-dpapi'
    | 'icacls'
    | 'nvidia-smi'
    | 'netstat'
    | 'fsutil';
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

/** `%SystemRoot%\System32`, from the process environment with the standard fallback. */
function system32(): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
}

/**
 * The persistent host reads one command per line from its standard input and runs it itself. It is NOT started with
 * `-Command -`: on some Windows builds that mode waits for more input before it runs a line that holds a `;` or a
 * `try`/`catch` (every script the agent sends), so the host never answered and every call timed out after 40 s
 * (found on a Windows 11 laptop: no default route, no process list, no enrollment). A loop that reads each line with
 * `[Console]::In.ReadLine()` has no such parser mode. The text sent is still only the agent's own fixed scripts
 * (`HostScript`); nothing from a caller or a payload ever reaches it.
 */
export const POWERSHELL_READ_LOOP =
  'while ($true) { $l = [Console]::In.ReadLine(); if ($null -eq $l) { break }; try { Invoke-Expression $l } catch { } }';

export const POWERSHELL_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  POWERSHELL_READ_LOOP,
] as const;

/** Loop mode: one long-lived process that prints a table every 5 seconds (measured 0.10% of a core). */
export const NVIDIA_SMI_LOOP_SECONDS = 5;

export const NVIDIA_SMI_ARGS = [
  '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,driver_version',
  '--format=csv,noheader,nounits',
  '-l',
  String(NVIDIA_SMI_LOOP_SECONDS),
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

// ---------------------------------------------------------------------------------------------------------------
// Credential protection on Windows (E6-8, docs/security/enrollment-credentials-design.md section 4.4)
// ---------------------------------------------------------------------------------------------------------------

// Fixed scripts, encoded: the DATA arrives on standard input (as base64), never in the script or on a command line,
// so a credential is never visible in a process list. The scripts have no parameter and read nothing else.
const DPAPI_PREAMBLE =
  "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  '$i=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($i);';
const DPAPI_SCOPE =
  '[System.Security.Cryptography.DataProtectionScope]::CurrentUser';
const DPAPI_SCRIPTS = {
  protect:
    DPAPI_PREAMBLE +
    `$o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,${DPAPI_SCOPE});[Console]::Out.Write([Convert]::ToBase64String($o))`,
  unprotect:
    DPAPI_PREAMBLE +
    `$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,${DPAPI_SCOPE});[Console]::Out.Write([Convert]::ToBase64String($o))`,
} as const;

/** One short-lived PowerShell process that protects or unprotects the base64 data on its standard input. */
export function dpapiCommand(mode: 'protect' | 'unprotect'): AllowedCommand {
  return {
    id: 'powershell-dpapi',
    executable: join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(DPAPI_SCRIPTS[mode], 'utf16le').toString('base64'),
    ],
    timeoutMs: 15_000,
  };
}

/** Well-known SIDs, so the call does not depend on the language of the system or on any user name. */
export const ACL_PRINCIPALS = [
  '*S-1-5-18', // SYSTEM
  '*S-1-5-32-544', // Administrators
  '*S-1-3-4', // OWNER RIGHTS: the service account that created the directory
] as const;

/**
 * Restricts the credential directory to SYSTEM, Administrators and its owner, with no inherited rights. The
 * directory is the fixed `credentialDirectory()` location, never a value from a config file or the environment.
 */
export function icaclsRestrictCommand(directory: string): AllowedCommand {
  return {
    id: 'icacls',
    executable: join(system32(), 'icacls.exe'),
    args: [
      directory,
      '/inheritance:r',
      '/grant:r',
      ...ACL_PRINCIPALS.map((principal) => `${principal}:(OI)(CI)F`),
    ],
    timeoutMs: 10_000,
  };
}

/** `%ProgramData%\SmdAgent\credentials`, with the standard fallback. The only place the Windows store uses. */
export function windowsCredentialDirectory(): string {
  return join(
    process.env['ProgramData'] ?? String.raw`C:\ProgramData`,
    'SmdAgent',
    'credentials',
  );
}
