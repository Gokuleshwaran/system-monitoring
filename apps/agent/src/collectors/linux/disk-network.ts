// Linux disk and network collectors (E4-11): totals for the slow sample and per-device detail.
import { statfs } from 'node:fs/promises';
import type { DiskPath } from './host-view.js';
import type {
  RawDiskIo,
  RawNetTotals,
  RawNic,
  RawVolume,
} from '../../normalize/raw.js';
import { classifyReadError } from '../read-error.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import type { ReadText } from '../values.js';
import { readProcFile } from './cpu-memory.js';
import {
  isVirtualNic,
  parseDiskstats,
  parseMounts,
  parseNetDev,
  sumDiskIo,
} from './proc-devices.js';

/** The block counts of one file system, as `fs.statfs` returns them. */
export interface FsStats {
  readonly blocks: number;
  readonly bfree: number;
  readonly bsize: number;
}
export type StatFs = (mountPoint: string) => Promise<FsStats>;

const realStatFs: StatFs = async (mountPoint) => {
  const stats = await statfs(mountPoint);
  return {
    blocks: Number(stats.blocks),
    bfree: Number(stats.bfree),
    bsize: Number(stats.bsize),
  };
};

export function createNetTotalsCollector(
  read: ReadText = readProcFile,
): Collector<RawNetTotals> {
  return {
    id: 'linux.net',
    group: 'slow',
    async collect() {
      let text: string;
      try {
        text = await read('/proc/net/dev');
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
      const nics = parseNetDev(text);
      if (nics === null)
        return unavailable('error', 'unexpected /proc/net/dev');
      let rxBytes = 0;
      let txBytes = 0;
      for (const nic of nics) {
        if (isVirtualNic(nic.device)) continue;
        rxBytes += nic.rxBytes;
        txBytes += nic.txBytes;
      }
      return ok({ rxBytes, txBytes });
    },
  };
}

export function createNicsCollector(
  read: ReadText = readProcFile,
): Collector<readonly RawNic[]> {
  return {
    id: 'linux.nics',
    group: 'devices',
    async collect() {
      let text: string;
      try {
        text = await read('/proc/net/dev');
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
      const nics = parseNetDev(text);
      if (nics === null)
        return unavailable('error', 'unexpected /proc/net/dev');
      return ok(nics.filter((nic) => nic.device !== 'lo'));
    },
  };
}

export function createDiskIoCollector(
  read: ReadText = readProcFile,
): Collector<RawDiskIo> {
  return {
    id: 'linux.disk_io',
    group: 'slow',
    async collect() {
      let text: string;
      try {
        text = await read('/proc/diskstats');
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
      const devices = parseDiskstats(text);
      if (devices === null)
        return unavailable('error', 'unexpected /proc/diskstats');
      return ok(sumDiskIo(devices));
    },
  };
}

export function createVolumesCollector(
  read: ReadText = readProcFile,
  stat: StatFs = realStatFs,
): Collector<readonly RawVolume[]> {
  return {
    id: 'linux.volumes',
    group: 'devices',
    async collect() {
      let mountsText: string;
      try {
        mountsText = await read('/proc/mounts');
      } catch (error) {
        return unavailable(classifyReadError(error));
      }
      const mounts = parseMounts(mountsText);
      if (mounts === null)
        return unavailable('error', 'unexpected /proc/mounts');

      // Per-device I/O is optional: without it the volumes still report size and usage.
      let counters: ReturnType<typeof parseDiskstats>;
      try {
        counters = parseDiskstats(await read('/proc/diskstats'));
      } catch {
        counters = null;
      }

      const volumes: RawVolume[] = [];
      let denied = 0;
      for (const mount of mounts) {
        try {
          const stats = await stat(mount.mountPoint);
          const totalBytes = stats.blocks * stats.bsize;
          const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
          if (!(totalBytes > 0) || usedBytes < 0) continue;
          const io = counters?.get(mount.device);
          volumes.push({
            device: mount.device,
            usedBytes,
            totalBytes,
            readBytes: io?.readBytes ?? null,
            writeBytes: io?.writeBytes ?? null,
          });
        } catch (error) {
          if (classifyReadError(error) === 'permission_denied') denied += 1;
          // One unreadable volume does not hide the others.
        }
      }
      if (volumes.length === 0 && denied > 0) {
        return unavailable('permission_denied');
      }
      return ok(volumes);
    },
  };
}

/**
 * The volumes an admin listed (`AGENT_DISK_PATHS`), for the Docker agent: each is a host path mounted read-only into the
 * container, reported under the host's name for it. The container's own mount table is never read, so its overlay root
 * cannot be reported as `/`. Per-volume I/O is not available this way and is left empty, never zero.
 */
export function createExplicitVolumesCollector(
  paths: readonly DiskPath[],
  stat: StatFs = realStatFs,
): Collector<readonly RawVolume[]> {
  return {
    id: 'linux.volumes',
    group: 'devices',
    async collect() {
      if (paths.length === 0) {
        return unavailable('unsupported', 'no disk paths configured');
      }
      const volumes: RawVolume[] = [];
      let denied = 0;
      for (const disk of paths) {
        try {
          const stats = await stat(disk.path);
          const totalBytes = stats.blocks * stats.bsize;
          const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
          if (!(totalBytes > 0) || usedBytes < 0) continue;
          volumes.push({
            device: disk.name,
            usedBytes,
            totalBytes,
            readBytes: null,
            writeBytes: null,
          });
        } catch (error) {
          if (classifyReadError(error) === 'permission_denied') denied += 1;
          // One unreadable path does not hide the others.
        }
      }
      if (volumes.length === 0) {
        return denied > 0
          ? unavailable('permission_denied')
          : unavailable('error', 'no configured disk path could be read');
      }
      return ok(volumes);
    },
  };
}
