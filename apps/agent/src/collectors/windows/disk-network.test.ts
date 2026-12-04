import { describe, expect, it } from 'vitest';
import { deviceSampleSchema, slowSampleSchema } from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { Normalizer } from '../../normalize/normalizer.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import {
  errnoError,
  loadFixture,
  loadJsonFixture,
} from '../../testing/fixtures.js';
import type { RunCommand } from '../exec.js';
import { runCommand } from '../exec.js';
import { unavailable } from '../types.js';
import {
  DISK_IO_SCRIPT,
  LOGICAL_DISKS_SCRIPT,
  NET_ADAPTERS_SCRIPT,
  createDiskIoCollector,
  createNetTotalsCollector,
  createNicsCollector,
  createVolumesCollector,
  parseDiskIo,
  parseLogicalDisks,
  parseNetAdapters,
  parseNetstatE,
} from './disk-network.js';
import type { HostRunner } from './disk-network.js';
import { PowerShellHost } from './powershell-host.js';
import type { HostResult } from './powershell-host.js';

/** A host that answers each script id with a fixed result. */
const hostWith = (answers: Record<string, HostResult>): HostRunner => ({
  run: async (script) => answers[script.id] ?? { ok: false, reason: 'error' },
});
const json = (name: string): HostResult => ({
  ok: true,
  json: loadJsonFixture(name),
});
const healthyHost = hostWith({
  'net-adapters': json('windows/net-adapter-statistics.json'),
  'logical-disks': json('windows/disk-volumes.json'),
  'disk-io': json('windows/disk-counters.json'),
});
const deniedHost = hostWith({
  'net-adapters': { ok: false, reason: 'permission_denied' },
  'logical-disks': { ok: false, reason: 'permission_denied' },
  'disk-io': { ok: false, reason: 'permission_denied' },
});
const garbageHost = hostWith({
  'net-adapters': { ok: true, json: { unexpected: true } },
  'logical-disks': { ok: true, json: 'text' },
  'disk-io': { ok: true, json: [] },
});
const missingHost = hostWith({
  'net-adapters': { ok: false, reason: 'unsupported' },
  'logical-disks': { ok: false, reason: 'unsupported' },
  'disk-io': { ok: false, reason: 'unsupported' },
});

describe('parsers', () => {
  it('reads netstat -e in English and in another language', () => {
    expect(parseNetstatE(loadFixture('windows/netstat-e.txt'))).toEqual({
      rxBytes: 91000000,
      txBytes: 42000000,
    });
    expect(
      parseNetstatE(loadFixture('windows/netstat-e-localized.txt')),
    ).toEqual({
      rxBytes: 3679800819,
      txBytes: 372171398,
    });
    expect(parseNetstatE('')).toBeNull();
    expect(parseNetstatE('Interface Statistics\nnothing here')).toBeNull();
  });
  it('reads adapter statistics as a list or a single object', () => {
    expect(
      parseNetAdapters(loadJsonFixture('windows/net-adapter-statistics.json')),
    ).toHaveLength(3);
    expect(
      parseNetAdapters(
        loadJsonFixture('windows/net-adapter-statistics-single.json'),
      ),
    ).toEqual([{ device: 'Ethernet', rxBytes: 91000000, txBytes: 42000000 }]);
    expect(
      parseNetAdapters([{ Name: 'x', ReceivedBytes: -1, SentBytes: 1 }]),
    ).toBeNull();
    expect(parseNetAdapters(null)).toBeNull();
  });
  it('reads volumes, skipping one without a size', () => {
    expect(
      parseLogicalDisks(loadJsonFixture('windows/disk-volumes.json')),
    ).toEqual([
      { device: 'C:', usedBytes: 380000000000, totalBytes: 500000000000 },
      { device: 'D:', usedBytes: 100000000000, totalBytes: 1000000000000 },
    ]);
    expect(
      parseLogicalDisks(loadJsonFixture('windows/disk-volumes-single.json')),
    ).toHaveLength(1);
    expect(
      parseLogicalDisks([{ DeviceID: 'C:', Size: 10, FreeSpace: 20 }]),
    ).toBeNull();
    expect(parseLogicalDisks([])).toEqual([]);
  });
  it('reads the disk byte counters', () => {
    expect(parseDiskIo(loadJsonFixture('windows/disk-counters.json'))).toEqual({
      readBytes: 8000000000,
      writeBytes: 5000000000,
    });
    expect(parseDiskIo({ ReadBytes: 'x' })).toBeNull();
    expect(parseDiskIo([])).toBeNull();
  });
  it('uses single-line read-only scripts', () => {
    for (const script of [
      NET_ADAPTERS_SCRIPT,
      LOGICAL_DISKS_SCRIPT,
      DISK_IO_SCRIPT,
    ]) {
      expect(script.body).not.toMatch(/[\r\n]/);
      expect(script.body).toMatch(/^Get-/);
      expect(script.body).not.toMatch(/Set-|Remove-|Stop-|Start-|Invoke-|New-/);
    }
  });
});

describe('Windows network collectors', () => {
  const netstat =
    (text: string): RunCommand =>
    async () =>
      text;
  const failing =
    (code: 'EACCES' | 'ENOENT'): RunCommand =>
    async () => {
      throw errnoError(code);
    };

  it('meets the collector contract (totals via netstat)', async () => {
    await expectCollectorContract({
      healthy: () =>
        createNetTotalsCollector(netstat(loadFixture('windows/netstat-e.txt'))),
      permissionDenied: () => createNetTotalsCollector(failing('EACCES')),
      malformed: () => createNetTotalsCollector(netstat('garbage')),
      missing: () => createNetTotalsCollector(failing('ENOENT')),
    });
  });
  it('meets the collector contract (interfaces)', async () => {
    await expectCollectorContract({
      healthy: () => createNicsCollector(healthyHost),
      permissionDenied: () => createNicsCollector(deniedHost),
      malformed: () => createNicsCollector(garbageHost),
      missing: () => createNicsCollector(missingHost),
    });
  });
  it('lists several interfaces', async () => {
    const result = await createNicsCollector(healthyHost).collect();
    expect(result.status === 'ok' && result.value.map((n) => n.device)).toEqual(
      ['Ethernet', 'Wi-Fi', 'vEthernet (Default Switch)'],
    );
  });
});

describe('Windows disk collectors', () => {
  it('meets the collector contract (disk I/O)', async () => {
    await expectCollectorContract({
      healthy: () => createDiskIoCollector(healthyHost),
      permissionDenied: () => createDiskIoCollector(deniedHost),
      malformed: () => createDiskIoCollector(garbageHost),
      missing: () => createDiskIoCollector(missingHost),
    });
  });
  it('meets the collector contract (volumes)', async () => {
    await expectCollectorContract({
      healthy: () => createVolumesCollector(healthyHost),
      permissionDenied: () => createVolumesCollector(deniedHost),
      malformed: () => createVolumesCollector(garbageHost),
      missing: () => createVolumesCollector(missingHost),
    });
  });
  it('reports no per-volume I/O (null), never 0', async () => {
    const result = await createVolumesCollector(healthyHost).collect();
    expect(result.status === 'ok' && result.value[0]).not.toHaveProperty(
      'readBytes',
    );
  });
});

describe('through the normalizer', () => {
  it('turns two readings into valid slow and device samples', async () => {
    const normalizer = new Normalizer(noopLogger);
    let bytes = 1_000_000;
    const host: HostRunner = {
      run: async (script) => {
        if (script.id === 'disk-io') {
          return {
            ok: true,
            json: { ReadBytes: bytes, WriteBytes: bytes * 2 },
          };
        }
        if (script.id === 'net-adapters') {
          return {
            ok: true,
            json: [
              { Name: 'Ethernet', ReceivedBytes: bytes, SentBytes: bytes },
            ],
          };
        }
        return healthyHost.run(script);
      },
    };
    const io = createDiskIoCollector(host);
    const volumes = createVolumesCollector(host);
    const nics = createNicsCollector(host);
    const slow = async (at: string) =>
      normalizer.slow(new Date(at), {
        gpu: unavailable('unsupported'),
        diskIo: await io.collect(),
        volumes: await volumes.collect(),
        net: unavailable('permission_denied'),
      });
    await slow('2026-12-04T10:00:00Z');
    bytes += 50_000;
    const second = await slow('2026-12-04T10:00:05Z');
    expect(second?.disk_read_bps).toBe(10_000);
    expect(second?.disk_write_bps).toBe(20_000);
    expect(second?.net_rx_bps).toBeNull();
    expect(second?.disk_used_pct_max).toBe(76);
    expect(slowSampleSchema.safeParse(second).success).toBe(true);

    const devices = async (at: string) =>
      normalizer.devices(new Date(at), {
        volumes: await volumes.collect(),
        nics: await nics.collect(),
        gpus: unavailable('unsupported'),
      });
    await devices('2026-12-04T10:01:00Z');
    bytes += 300_000;
    const out = await devices('2026-12-04T10:01:30Z');
    expect(out.find((s) => s.kind === 'nic')).toMatchObject({ rx_bps: 10_000 });
    for (const sample of out) {
      expect(deviceSampleSchema.safeParse(sample).success).toBe(true);
    }
  });
});

describe.skipIf(process.platform !== 'win32')('real Windows host', () => {
  it('reads netstat, adapters, volumes and disk counters', async () => {
    const host = new PowerShellHost();
    try {
      const net = await createNetTotalsCollector(runCommand).collect();
      expect(net.status).toBe('ok');
      const nics = await createNicsCollector(host).collect();
      expect(nics.status).toBe('ok');
      const volumes = await createVolumesCollector(host).collect();
      expect(volumes.status).toBe('ok');
      if (volumes.status === 'ok') {
        expect(volumes.value.length).toBeGreaterThan(0);
        for (const volume of volumes.value) {
          expect(volume.usedBytes).toBeLessThanOrEqual(volume.totalBytes);
        }
      }
      const io = await createDiskIoCollector(host).collect();
      expect(io.status).toBe('ok');
    } finally {
      host.close();
    }
  }, 60_000);
});
