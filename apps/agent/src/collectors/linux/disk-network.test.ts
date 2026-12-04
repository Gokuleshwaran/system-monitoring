import { describe, expect, it } from 'vitest';
import { deviceSampleSchema, slowSampleSchema } from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { Normalizer } from '../../normalize/normalizer.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { errnoError, loadFixture } from '../../testing/fixtures.js';
import { unavailable } from '../types.js';
import type { ReadText } from '../values.js';
import {
  createDiskIoCollector,
  createNetTotalsCollector,
  createNicsCollector,
  createVolumesCollector,
} from './disk-network.js';
import type { StatFs } from './disk-network.js';
import {
  isWholeDisk,
  parseDiskstats,
  parseMounts,
  parseNetDev,
  sumDiskIo,
} from './proc-devices.js';

const files =
  (map: Record<string, string>): ReadText =>
  async (path) => {
    const name = map[path];
    if (name === undefined) throw errnoError('ENOENT');
    return loadFixture(name);
  };
const healthy = files({
  '/proc/net/dev': 'linux/proc-net-dev.txt',
  '/proc/diskstats': 'linux/proc-diskstats.txt',
  '/proc/mounts': 'linux/proc-mounts.txt',
});
const denied: ReadText = async () => {
  throw errnoError('EACCES');
};
const garbage: ReadText = async () => 'this is not a proc file\n';
const missing: ReadText = async () => {
  throw errnoError('ENOENT');
};
const stat: StatFs = async (mountPoint) =>
  mountPoint === '/'
    ? { blocks: 1000, bfree: 400, bsize: 4096 }
    : { blocks: 2000, bfree: 1900, bsize: 4096 };

describe('parsers', () => {
  it('parses /proc/net/dev including loopback and virtual interfaces', () => {
    const nics = parseNetDev(loadFixture('linux/proc-net-dev.txt'));
    expect(nics?.map((n) => n.device)).toEqual([
      'lo',
      'eth0',
      'eth1',
      'docker0',
    ]);
    expect(nics?.[1]).toEqual({
      device: 'eth0',
      rxBytes: 91000000,
      txBytes: 42000000,
    });
    expect(parseNetDev('nothing')).toBeNull();
  });
  it('parses /proc/diskstats and sums only whole disks', () => {
    const devices = parseDiskstats(loadFixture('linux/proc-diskstats.txt'));
    expect(devices?.get('sda1')).toEqual({
      readBytes: 900000 * 512,
      writeBytes: 600000 * 512,
    });
    expect(sumDiskIo(devices!)).toEqual({
      readBytes: (960000 + 4000000) * 512,
      writeBytes: (640000 + 2400000) * 512,
    });
    expect(parseDiskstats('')).toBeNull();
  });
  it('tells whole disks from partitions, loop and device-mapper devices', () => {
    for (const name of ['sda', 'vdb', 'xvda', 'nvme0n1', 'mmcblk0']) {
      expect(isWholeDisk(name)).toBe(true);
    }
    for (const name of [
      'sda1',
      'nvme0n1p2',
      'mmcblk0p1',
      'loop0',
      'dm-0',
      'ram0',
    ]) {
      expect(isWholeDisk(name)).toBe(false);
    }
  });
  it('keeps real block-device mounts once and skips pseudo, overlay and network file systems', () => {
    expect(parseMounts(loadFixture('linux/proc-mounts.txt'))).toEqual([
      { device: 'sda1', mountPoint: '/' },
      { device: 'nvme0n1p2', mountPoint: '/data' },
    ]);
    expect(parseMounts('garbage')).toBeNull();
  });
});

describe('Linux network collectors', () => {
  it('meets the collector contract (totals)', async () => {
    await expectCollectorContract({
      healthy: () => createNetTotalsCollector(healthy),
      permissionDenied: () => createNetTotalsCollector(denied),
      malformed: () => createNetTotalsCollector(garbage),
      missing: () => createNetTotalsCollector(missing),
    });
  });
  it('meets the collector contract (interfaces)', async () => {
    await expectCollectorContract({
      healthy: () => createNicsCollector(healthy),
      permissionDenied: () => createNicsCollector(denied),
      malformed: () => createNicsCollector(garbage),
      missing: () => createNicsCollector(missing),
    });
  });
  it('totals physical interfaces only (no loopback, no docker bridge)', async () => {
    expect(await createNetTotalsCollector(healthy).collect()).toEqual({
      status: 'ok',
      value: { rxBytes: 91000000 + 1200000, txBytes: 42000000 + 800000 },
    });
  });
  it('lists several interfaces without loopback', async () => {
    const result = await createNicsCollector(healthy).collect();
    expect(result.status === 'ok' && result.value.map((n) => n.device)).toEqual(
      ['eth0', 'eth1', 'docker0'],
    );
  });
});

describe('Linux disk collectors', () => {
  it('meets the collector contract (disk I/O)', async () => {
    await expectCollectorContract({
      healthy: () => createDiskIoCollector(healthy),
      permissionDenied: () => createDiskIoCollector(denied),
      malformed: () => createDiskIoCollector(garbage),
      missing: () => createDiskIoCollector(missing),
    });
  });
  it('meets the collector contract (volumes)', async () => {
    await expectCollectorContract({
      healthy: () => createVolumesCollector(healthy, stat),
      permissionDenied: () => createVolumesCollector(denied, stat),
      malformed: () => createVolumesCollector(garbage, stat),
      missing: () => createVolumesCollector(missing, stat),
    });
  });
  it('reports used and total bytes, with I/O where /proc/diskstats knows the device', async () => {
    const result = await createVolumesCollector(healthy, stat).collect();
    expect(result).toEqual({
      status: 'ok',
      value: [
        {
          device: 'sda1',
          usedBytes: 600 * 4096,
          totalBytes: 1000 * 4096,
          readBytes: 900000 * 512,
          writeBytes: 600000 * 512,
        },
        {
          device: 'nvme0n1p2',
          usedBytes: 100 * 4096,
          totalBytes: 2000 * 4096,
          readBytes: null,
          writeBytes: null,
        },
      ],
    });
  });
  it('keeps the volumes that can be read when one fails, and reports denial only if none can', async () => {
    const partial: StatFs = async (mountPoint) => {
      if (mountPoint === '/data') throw errnoError('EACCES');
      return stat(mountPoint);
    };
    const some = await createVolumesCollector(healthy, partial).collect();
    expect(some.status === 'ok' && some.value).toHaveLength(1);
    const none = await createVolumesCollector(healthy, async () => {
      throw errnoError('EACCES');
    }).collect();
    expect(none).toEqual(unavailable('permission_denied'));
  });
  it('does not report mount points', async () => {
    const result = await createVolumesCollector(healthy, stat).collect();
    expect(JSON.stringify(result)).not.toContain('/data');
  });
});

describe('through the normalizer', () => {
  it('turns two readings into valid slow and device samples', async () => {
    const normalizer = new Normalizer(noopLogger);
    let rx = 91000000;
    const net = createNetTotalsCollector(async () =>
      loadFixture('linux/proc-net-dev.txt').replace('91000000', String(rx)),
    );
    const io = createDiskIoCollector(healthy);
    const volumes = createVolumesCollector(healthy, stat);
    const nics = createNicsCollector(async () =>
      loadFixture('linux/proc-net-dev.txt').replace('91000000', String(rx)),
    );
    const read = async () => ({
      diskIo: await io.collect(),
      volumes: await volumes.collect(),
      net: await net.collect(),
      gpu: unavailable('unsupported'),
    });
    const first = normalizer.slow(
      new Date('2026-12-04T10:00:00Z'),
      await read(),
    );
    expect(first?.net_rx_bps).toBeNull();
    expect(first?.disk_used_pct_max).toBe(60);
    rx += 5000;
    const second = normalizer.slow(
      new Date('2026-12-04T10:00:05Z'),
      await read(),
    );
    expect(second?.net_rx_bps).toBe(1000);
    expect(slowSampleSchema.safeParse(second).success).toBe(true);

    const devices = (at: string) =>
      Promise.all([volumes.collect(), nics.collect()]).then(([v, n]) =>
        normalizer.devices(new Date(at), {
          volumes: v,
          nics: n,
          gpus: unavailable('unsupported'),
        }),
      );
    await devices('2026-12-04T10:00:00Z');
    rx += 30000;
    const out = await devices('2026-12-04T10:00:30Z');
    expect(out.filter((s) => s.kind === 'disk')).toHaveLength(2);
    expect(
      out.find((s) => s.kind === 'nic' && s.device === 'eth0'),
    ).toMatchObject({
      rx_bps: 1000,
    });
    for (const sample of out) {
      expect(deviceSampleSchema.safeParse(sample).success).toBe(true);
    }
  });
});
