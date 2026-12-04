import { describe, expect, it } from 'vitest';
import { enrollRequestSchema, fastSampleSchema } from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { Normalizer } from '../../normalize/normalizer.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { errnoError } from '../../testing/fixtures.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
  nodeOs,
} from './cpu-memory.js';
import type { OsSource } from './cpu-memory.js';

const times = (user: number, sys: number, idle: number) => ({
  user,
  nice: 0,
  sys,
  idle,
  irq: 0,
});
const GIB = 1024 ** 3;

const fake = (overrides: Partial<OsSource> = {}): OsSource => ({
  cpus: () => [
    { model: 'Example CPU Model', times: times(1000, 500, 8500) },
    { model: 'Example CPU Model', times: times(1000, 500, 8500) },
  ],
  totalmem: () => 16 * GIB,
  freemem: () => 6 * GIB,
  hostname: () => 'host-a.example.test',
  arch: () => 'x64',
  version: () => 'Example Windows 11',
  release: () => '10.0.26100',
  availableParallelism: () => 2,
  ...overrides,
});

const denied = fake({
  cpus: () => {
    throw errnoError('EACCES');
  },
  totalmem: () => {
    throw errnoError('EACCES');
  },
  hostname: () => {
    throw errnoError('EACCES');
  },
});
const malformed = fake({
  cpus: () => [{ model: 'x', times: times(Number.NaN, -5, 1) }],
  totalmem: () => 0,
  hostname: () => {
    throw new Error('unexpected');
  },
});

describe('Windows CPU collector', () => {
  it('meets the collector contract', async () => {
    await expectCollectorContract({
      healthy: () => createCpuCollector(fake()),
      permissionDenied: () => createCpuCollector(denied),
      malformed: () => createCpuCollector(malformed),
    });
  });

  it('sums all logical CPUs and has no load average', async () => {
    const result = await createCpuCollector(fake()).collect();
    expect(result).toEqual({
      status: 'ok',
      value: { user: 2000, system: 1000, idle: 17000, total: 20000 },
    });
  });

  it('reports an empty CPU list as an error, not as 0% load', async () => {
    const result = await createCpuCollector(fake({ cpus: () => [] })).collect();
    expect(result).toMatchObject({ status: 'unavailable', reason: 'error' });
  });

  it('gives valid samples through the normalizer', async () => {
    let busy = 0;
    const os = fake({
      cpus: () => [{ model: 'm', times: times(1000 + busy, 500, 8500 + busy) }],
    });
    const collector = createCpuCollector(os);
    const memory = createMemoryCollector(os);
    const normalizer = new Normalizer(noopLogger);
    const mem = await memory.collect();
    const first = normalizer.fast(new Date('2026-12-04T10:00:00Z'), {
      cpu: await collector.collect(),
      memory: mem,
    });
    expect(first?.cpu_pct).toBeNull();
    busy = 2000; // 2000 ms busy and 2000 ms idle more: 50% over the interval
    const second = normalizer.fast(new Date('2026-12-04T10:00:02Z'), {
      cpu: await collector.collect(),
      memory: mem,
    });
    expect(second?.cpu_pct).toBe(50);
    expect(second?.load_avg_1).toBeNull();
    expect(second?.swap_used_bytes).toBeNull();
    expect(second?.mem_used_bytes).toBe(10 * GIB);
    expect(fastSampleSchema.safeParse(second).success).toBe(true);
  });
});

describe('Windows memory collector', () => {
  it('meets the collector contract', async () => {
    await expectCollectorContract({
      healthy: () => createMemoryCollector(fake()),
      permissionDenied: () => createMemoryCollector(denied),
      malformed: () => createMemoryCollector(malformed),
    });
  });
  it('reports swap as unavailable (null), never 0', async () => {
    const result = await createMemoryCollector(fake()).collect();
    expect(result).toMatchObject({
      status: 'ok',
      value: {
        totalBytes: 16 * GIB,
        availableBytes: 6 * GIB,
        swapUsedBytes: null,
      },
    });
  });
});

describe('Windows system collector', () => {
  it('returns metadata the enrollment contract accepts, without is_vm', async () => {
    const result = await createSystemCollector(fake()).collect();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.value).toEqual({
      arch: 'x64',
      hostname: 'host-a.example.test',
      os_version: 'Example Windows 11 10.0.26100',
      cpu_model: 'Example CPU Model',
      cpu_logical_cores: 2,
      ram_total_bytes: 16 * GIB,
    });
    expect(
      enrollRequestSchema.safeParse({
        enrollment_token: 't',
        reported_ip: '192.0.2.10',
        agent_version: '0.0.0',
        os_family: 'windows',
        ...result.value,
      }).success,
    ).toBe(true);
  });
  it('reports denied access and unexpected errors as unavailable', async () => {
    expect(await createSystemCollector(denied).collect()).toMatchObject({
      reason: 'permission_denied',
    });
    expect(await createSystemCollector(malformed).collect()).toMatchObject({
      reason: 'error',
    });
  });
});

describe.skipIf(process.platform !== 'win32')('real Windows host', () => {
  it('returns plausible values from node:os', async () => {
    const cpu = await createCpuCollector(nodeOs).collect();
    const memory = await createMemoryCollector(nodeOs).collect();
    const system = await createSystemCollector(nodeOs).collect();
    expect(cpu.status).toBe('ok');
    expect(memory.status).toBe('ok');
    expect(system.status).toBe('ok');
    if (memory.status === 'ok') {
      expect(memory.value.availableBytes).toBeLessThanOrEqual(
        memory.value.totalBytes,
      );
    }
  });
});
