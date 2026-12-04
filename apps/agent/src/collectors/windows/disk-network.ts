// Windows disk and network collectors (E4-12). Network totals come from `netstat -e` (a cheap native program),
// everything else from fixed queries in the persistent PowerShell host. The queries return numbers and
// adapter names only, and use locale-independent classes, so no output text depends on the display language.
import type {
  RawDiskIo,
  RawNetTotals,
  RawNic,
  RawVolume,
} from '../../normalize/raw.js';
import { netstatCommand } from '../commands.js';
import { runCommand } from '../exec.js';
import type { RunCommand } from '../exec.js';
import { classifyReadError } from '../read-error.js';
import { ok, unavailable } from '../types.js';
import type { Collector, CollectorResult } from '../types.js';
import type {
  HostResult,
  HostScript,
  PowerShellHost,
} from './powershell-host.js';

/** The part of the host the collectors need (a fake in tests). */
export type HostRunner = Pick<PowerShellHost, 'run'>;

export const NET_ADAPTERS_SCRIPT: HostScript = {
  id: 'net-adapters',
  body: 'Get-NetAdapterStatistics | ForEach-Object { @{ Name = $_.Name; ReceivedBytes = $_.ReceivedBytes; SentBytes = $_.SentBytes } }',
};

export const LOGICAL_DISKS_SCRIPT: HostScript = {
  id: 'logical-disks',
  body: "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ DeviceID = $_.DeviceID; Size = $_.Size; FreeSpace = $_.FreeSpace } }",
};

/** Raw (cumulative) disk byte counters for all physical disks together. */
export const DISK_IO_SCRIPT: HostScript = {
  id: 'disk-io',
  body: 'Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name=\'_Total\'" | ForEach-Object { @{ ReadBytes = $_.DiskReadBytesPerSec; WriteBytes = $_.DiskWriteBytesPerSec } }',
};

const rowsOf = (json: unknown): Record<string, unknown>[] =>
  (Array.isArray(json) ? json : json === null ? [] : [json]).filter(
    (row): row is Record<string, unknown> =>
      typeof row === 'object' && row !== null,
  );

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;

/**
 * Total received and sent bytes from `netstat -e`. The labels are localized, so the first line whose only
 * numbers are two counters is used (the "Bytes" row, always first).
 */
export function parseNetstatE(text: string): RawNetTotals | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\D*?(\d+)\s+(\d+)\s*$/.exec(line.trim());
    if (!match) continue;
    const rxBytes = Number(match[1]);
    const txBytes = Number(match[2]);
    if (Number.isSafeInteger(rxBytes) && Number.isSafeInteger(txBytes)) {
      return { rxBytes, txBytes };
    }
  }
  return null;
}

export function parseNetAdapters(json: unknown): RawNic[] | null {
  const nics: RawNic[] = [];
  for (const row of rowsOf(json)) {
    const rx = count(row['ReceivedBytes']);
    const tx = count(row['SentBytes']);
    const name = row['Name'];
    if (typeof name !== 'string' || name === '' || rx === null || tx === null) {
      continue;
    }
    nics.push({ device: name, rxBytes: rx, txBytes: tx });
  }
  return nics.length === 0 ? null : nics;
}

export function parseLogicalDisks(json: unknown): RawVolume[] | null {
  // `null` means the query found no fixed disks; any other non-object is unexpected output.
  if (json !== null && typeof json !== 'object') return null;
  const rows = rowsOf(json);
  const volumes: RawVolume[] = [];
  for (const row of rows) {
    const id = row['DeviceID'];
    const size = count(row['Size']);
    const free = count(row['FreeSpace']);
    // A volume that reports no size (locked, offline) is skipped, not shown as empty.
    if (typeof id !== 'string' || !/^[A-Za-z]:$/.test(id)) continue;
    if (size === null || size === 0 || free === null || free > size) continue;
    volumes.push({
      device: id.toUpperCase(),
      usedBytes: size - free,
      totalBytes: size,
    });
  }
  return rows.length > 0 && volumes.length === 0 ? null : volumes;
}

export function parseDiskIo(json: unknown): RawDiskIo | null {
  const row = rowsOf(json)[0];
  if (!row) return null;
  const readBytes = count(row['ReadBytes']);
  const writeBytes = count(row['WriteBytes']);
  return readBytes === null || writeBytes === null
    ? null
    : { readBytes, writeBytes };
}

/** Runs a host script and maps its result; `parse` returning `null` means unexpected output. */
async function viaHost<T>(
  host: HostRunner,
  script: HostScript,
  parse: (json: unknown) => T | null,
): Promise<CollectorResult<T>> {
  const result: HostResult = await host.run(script);
  if (!result.ok) return unavailable(result.reason);
  const value = parse(result.json);
  return value === null
    ? unavailable('error', `unexpected ${script.id} output`)
    : ok(value);
}

export function createNetTotalsCollector(
  run: RunCommand = runCommand,
): Collector<RawNetTotals> {
  return {
    id: 'windows.net',
    group: 'slow',
    async collect() {
      let text: string;
      try {
        text = await run(netstatCommand());
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
      const totals = parseNetstatE(text);
      return totals === null
        ? unavailable('error', 'unexpected netstat output')
        : ok(totals);
    },
  };
}

export function createNicsCollector(
  host: HostRunner,
): Collector<readonly RawNic[]> {
  return {
    id: 'windows.nics',
    group: 'devices',
    collect: () => viaHost(host, NET_ADAPTERS_SCRIPT, parseNetAdapters),
  };
}

export function createVolumesCollector(
  host: HostRunner,
): Collector<readonly RawVolume[]> {
  return {
    id: 'windows.volumes',
    group: 'devices',
    collect: () => viaHost(host, LOGICAL_DISKS_SCRIPT, parseLogicalDisks),
  };
}

export function createDiskIoCollector(host: HostRunner): Collector<RawDiskIo> {
  return {
    id: 'windows.disk_io',
    group: 'slow',
    collect: () => viaHost(host, DISK_IO_SCRIPT, parseDiskIo),
  };
}
