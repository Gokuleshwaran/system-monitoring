import { describe, expect, it } from 'vitest';
import { enrollRequestSchema, fastSampleSchema } from '@smd/api-contracts';
import { hostMetadataShape } from '@smd/api-contracts';
import { z } from 'zod';
import { Normalizer } from '../../normalize/normalizer.js';
import { noopLogger } from '../../logging/types.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { errnoError, loadFixture } from '../../testing/fixtures.js';
import type { ReadText } from '../values.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
} from './cpu-memory.js';
import {
  parseCpuInfo,
  parseLoadAvg,
  parseMeminfo,
  parseOsRelease,
  parseProcStat,
} from './proc-parsers.js';

const files =
  (map: Record<string, string>): ReadText =>
  async (path) => {
    const name = map[path];
    if (name === undefined) throw errnoError('ENOENT');
    return loadFixture(name);
  };
const healthy = files({
  '/proc/stat': 'linux/proc-stat.txt',
  '/proc/loadavg': 'linux/proc-loadavg.txt',
  '/proc/meminfo': 'linux/proc-meminfo.txt',
  '/proc/cpuinfo': 'linux/proc-cpuinfo.txt',
  '/etc/os-release': 'linux/os-release.txt',
});
const denied: ReadText = async () => {
  throw errnoError('EACCES');
};
const garbage: ReadText = async () => 'this is not a proc file\n';
const missing: ReadText = async () => {
  throw errnoError('ENOENT');
};

describe('parsers', () => {
  it('parses /proc/stat: user includes nice, system includes irq, idle includes iowait', () => {
    expect(parseProcStat(loadFixture('linux/proc-stat.txt'))).toEqual({
      user: 4705 + 150,
      system: 3120 + 0 + 95,
      idle: 84220 + 210,
      total: 4855 + 3215 + 84430 + 0,
    });
  });
  it('rejects malformed /proc/stat', () => {
    expect(
      parseProcStat(loadFixture('linux/proc-stat-malformed.txt')),
    ).toBeNull();
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('cpu  1 2 3')).toBeNull();
  });
  it('parses the load average', () => {
    expect(parseLoadAvg(loadFixture('linux/proc-loadavg.txt'))).toBe(0.42);
    expect(parseLoadAvg('x y z')).toBeNull();
    expect(parseLoadAvg('')).toBeNull();
  });
  it('parses /proc/meminfo with MemAvailable and swap', () => {
    expect(parseMeminfo(loadFixture('linux/proc-meminfo.txt'))).toEqual({
      totalBytes: 16384000 * 1024,
      availableBytes: 8192000 * 1024,
      swapUsedBytes: (2097152 - 1572864) * 1024,
    });
  });
  it('estimates available memory on old kernels and leaves swap null without swap data', () => {
    expect(
      parseMeminfo(loadFixture('linux/proc-meminfo-no-available.txt')),
    ).toEqual({
      totalBytes: 16384000 * 1024,
      availableBytes: (2048000 + 512000 + 4096000) * 1024,
      swapUsedBytes: null,
    });
  });
  it('rejects malformed /proc/meminfo', () => {
    expect(
      parseMeminfo(loadFixture('linux/proc-meminfo-malformed.txt')),
    ).toBeNull();
    expect(parseMeminfo('MemTotal: 0 kB\nMemAvailable: 0 kB')).toBeNull();
  });
  it('reads core count, model and the hypervisor flag', () => {
    expect(parseCpuInfo(loadFixture('linux/proc-cpuinfo.txt'))).toEqual({
      cpu_model: 'Example CPU Model 3.00GHz',
      cpu_logical_cores: 4,
      is_vm: true,
    });
    expect(
      parseCpuInfo(loadFixture('linux/proc-cpuinfo-physical.txt')),
    ).toMatchObject({
      cpu_logical_cores: 2,
      is_vm: false,
    });
    expect(parseCpuInfo('nothing useful')).toEqual({});
  });
  it('reads the pretty OS name', () => {
    expect(parseOsRelease(loadFixture('linux/os-release.txt'))).toBe(
      'Example Linux 24.04 LTS',
    );
    expect(parseOsRelease('ID=x')).toBeNull();
    expect(parseOsRelease('PRETTY_NAME=Plain')).toBe('Plain');
  });
});

describe('Linux CPU collector', () => {
  it('meets the collector contract (healthy, denied, malformed, missing)', async () => {
    await expectCollectorContract({
      healthy: () => createCpuCollector(healthy),
      permissionDenied: () => createCpuCollector(denied),
      malformed: () => createCpuCollector(garbage),
      missing: () => createCpuCollector(missing),
    });
  });
  it('returns load average null when only that file is unreadable', async () => {
    const read: ReadText = async (path) => {
      if (path === '/proc/loadavg') throw errnoError('EACCES');
      return healthy(path);
    };
    const result = await createCpuCollector(read).collect();
    expect(result).toMatchObject({ status: 'ok', value: { loadAvg1: null } });
  });
  it('produces valid fast samples through the normalizer (first null, then a percentage)', async () => {
    const collector = createCpuCollector(healthy);
    const memory = createMemoryCollector(healthy);
    const normalizer = new Normalizer(noopLogger);
    const sampleTimes = [
      new Date('2026-12-04T10:00:00Z'),
      new Date('2026-12-04T10:00:02Z'),
    ];
    const cpu1 = await collector.collect();
    const mem = await memory.collect();
    const first = normalizer.fast(sampleTimes[0]!, { cpu: cpu1, memory: mem });
    expect(first?.cpu_pct).toBeNull();
    expect(first?.mem_used_bytes).toBe((16384000 - 8192000) * 1024);
    const more = async (): ReturnType<ReadText> =>
      'cpu  4805 150 3170 84320 210 0 95 0 0 0\n';
    const cpu2 = await createCpuCollector(async (p) =>
      p === '/proc/stat' ? more() : healthy(p),
    ).collect();
    const second = normalizer.fast(sampleTimes[1]!, { cpu: cpu2, memory: mem });
    expect(second?.cpu_pct).toBe(60);
    expect(fastSampleSchema.safeParse(second).success).toBe(true);
  });
});

describe('Linux memory collector', () => {
  it('meets the collector contract', async () => {
    await expectCollectorContract({
      healthy: () => createMemoryCollector(healthy),
      permissionDenied: () => createMemoryCollector(denied),
      malformed: () => createMemoryCollector(garbage),
      missing: () => createMemoryCollector(missing),
    });
  });
});

describe('Linux system collector', () => {
  const host = { hostname: () => 'host-a.example.test', arch: () => 'x64' };

  it('returns host metadata that the enrollment contract accepts', async () => {
    const result = await createSystemCollector(healthy, host).collect();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.value).toEqual({
      arch: 'x64',
      hostname: 'host-a.example.test',
      cpu_model: 'Example CPU Model 3.00GHz',
      cpu_logical_cores: 4,
      is_vm: true,
      ram_total_bytes: 16384000 * 1024,
      os_version: 'Example Linux 24.04 LTS',
    });
    expect(
      z.strictObject(hostMetadataShape).safeParse(result.value).success,
    ).toBe(true);
    expect(
      enrollRequestSchema.safeParse({
        enrollment_token: 't',
        reported_ip: '192.0.2.10',
        agent_version: '0.0.0',
        os_family: 'linux',
        ...result.value,
      }).success,
    ).toBe(true);
  });

  it('leaves out what it cannot read instead of guessing', async () => {
    const result = await createSystemCollector(denied, host).collect();
    expect(result).toEqual({
      status: 'ok',
      value: { arch: 'x64', hostname: 'host-a.example.test' },
    });
  });

  it('never reports a user name, path or environment', async () => {
    const result = await createSystemCollector(healthy, host).collect();
    expect(
      Object.keys(result.status === 'ok' ? result.value : {}).sort(),
    ).toEqual([
      'arch',
      'cpu_logical_cores',
      'cpu_model',
      'hostname',
      'is_vm',
      'os_version',
      'ram_total_bytes',
    ]);
  });
});
