// Pure parsers for Linux disk and network text (E4-11): `/proc/net/dev`, `/proc/diskstats`, `/proc/mounts`.
// They return `null` for text that does not look right and never invent a number. Mount points are paths and
// are not reported; a volume is identified by its device name (for example `sda1`).
import type { RawDiskIo, RawNic } from '../../normalize/raw.js';

function toNumber(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** Interfaces that only duplicate traffic already counted on a physical interface. */
const VIRTUAL_NIC = /^(?:lo|veth.*|docker\d*|br-.*|virbr\d*)$/;

export function isVirtualNic(name: string): boolean {
  return VIRTUAL_NIC.test(name);
}

/** Cumulative received and sent bytes per interface from `/proc/net/dev` (all interfaces, loopback included). */
export function parseNetDev(text: string): RawNic[] | null {
  const nics: RawNic[] = [];
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const fields = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    const rx = toNumber(fields[0]);
    const tx = toNumber(fields[8]);
    if (name === '' || rx === null || tx === null) continue;
    nics.push({ device: name, rxBytes: rx, txBytes: tx });
  }
  return nics.length === 0 ? null : nics;
}

const SECTOR_BYTES = 512;

export interface DiskCounters {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** Cumulative bytes read and written per block device (partitions included) from `/proc/diskstats`. */
export function parseDiskstats(text: string): Map<string, DiskCounters> | null {
  const devices = new Map<string, DiskCounters>();
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    const name = f[2];
    const sectorsRead = toNumber(f[5]);
    const sectorsWritten = toNumber(f[9]);
    if (name === undefined || sectorsRead === null || sectorsWritten === null) {
      continue;
    }
    devices.set(name, {
      readBytes: sectorsRead * SECTOR_BYTES,
      writeBytes: sectorsWritten * SECTOR_BYTES,
    });
  }
  return devices.size === 0 ? null : devices;
}

/** sda, vda, xvda and nvme0n1 / mmcblk0 are whole disks; sda1, nvme0n1p1, loop0, ram0 and dm-0 are not. */
export function isWholeDisk(name: string): boolean {
  return /^(?:[shv]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name);
}

/** Total I/O of all physical disks. Partitions are skipped so the same bytes are not counted twice. */
export function sumDiskIo(
  devices: ReadonlyMap<string, DiskCounters>,
): RawDiskIo {
  let readBytes = 0;
  let writeBytes = 0;
  for (const [name, counters] of devices) {
    if (!isWholeDisk(name)) continue;
    readBytes += counters.readBytes;
    writeBytes += counters.writeBytes;
  }
  return { readBytes, writeBytes };
}

/** File systems that live on real storage. Pseudo, memory, overlay and network file systems are skipped. */
const STORAGE_FS = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'zfs',
  'f2fs',
  'vfat',
  'exfat',
  'ntfs',
  'ntfs3',
  'reiserfs',
  'jfs',
]);

export interface Mount {
  /** The device name without `/dev/` (for example `sda1`). */
  readonly device: string;
  /** Used only to ask the kernel for sizes; never reported. */
  readonly mountPoint: string;
}

/** The distinct block-device mounts in `/proc/mounts`; a device mounted twice is listed once. */
export function parseMounts(text: string): Mount[] | null {
  const mounts: Mount[] = [];
  const seen = new Set<string>();
  let rows = 0;
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const [source, mountPoint, type] = fields;
    // A mount line has six fields and ends with the two dump/pass numbers.
    if (
      fields.length < 6 ||
      !/^\d+$/.test(fields[4] ?? '') ||
      !/^\d+$/.test(fields[5] ?? '')
    ) {
      continue;
    }
    if (!source || !mountPoint || !type) continue;
    rows += 1;
    if (!STORAGE_FS.has(type) || !source.startsWith('/dev/')) continue;
    const device = source.slice('/dev/'.length).split('/').pop() ?? '';
    if (device === '' || seen.has(device)) continue;
    seen.add(device);
    // /proc/mounts escapes spaces as \040.
    mounts.push({ device, mountPoint: mountPoint.replaceAll('\\040', ' ') });
  }
  return rows === 0 ? null : mounts;
}
