import { describe, expect, it } from 'vitest';
import {
  processInventoryRequestSchema,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import {
  MAX_INVENTORY_PROCESSES,
  MAX_PROCESS_NAME_LENGTH,
} from '@smd/shared-types';
import { noopLogger } from '../../logging/types.js';
import { ProcessNormalizer } from '../../normalize/processes.js';
import type { RawProcess } from '../../normalize/raw.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { errnoError, loadFixture } from '../../testing/fixtures.js';
import { ok } from '../types.js';
import type { ReadText } from '../values.js';
import {
  createProcessInventoryCollector,
  createTopProcessesCollector,
  parseBootTime,
  parseProcessStat,
  parseVmRss,
  scanProcesses,
} from './processes.js';

const BOOT = 1764800000;
const virtualFs: Record<string, string> = {
  '/proc/stat': `cpu  1 1 1 1\nbtime ${BOOT}\n`,
  '/proc/1234/stat': loadFixture('linux/proc-pid-1234-stat.txt'),
  '/proc/1234/status': loadFixture('linux/proc-pid-1234-status.txt'),
  '/proc/5678/stat': loadFixture('linux/proc-pid-5678-stat.txt'),
  '/proc/5678/status': loadFixture('linux/proc-pid-5678-status.txt'),
  '/proc/2/stat': loadFixture('linux/proc-pid-2-stat.txt'),
  '/proc/2/status': loadFixture('linux/proc-pid-2-status.txt'),
};
const readVirtual: ReadText = async (path) => {
  const text = virtualFs[path];
  if (text === undefined) throw errnoError('ENOENT');
  return text;
};
const pids = async () => ['1', 'self', '2', '1234', '5678', 'net', 'sys'];
// pid 1 has no entry: it "ended" between listing and reading.

describe('parsers', () => {
  it('reads the name (with spaces and parentheses), CPU seconds and start ticks', () => {
    expect(parseProcessStat(virtualFs['/proc/1234/stat']!)).toEqual({
      pid: 1234,
      name: 'example-service',
      cpuSeconds: (120 + 30) / 100,
      startTicks: 5000,
    });
    expect(parseProcessStat(virtualFs['/proc/5678/stat']!)).toMatchObject({
      pid: 5678,
      name: 'a b) c',
      cpuSeconds: 0.06,
    });
  });
  it('rejects malformed stat text', () => {
    expect(
      parseProcessStat(loadFixture('linux/proc-pid-bad-stat.txt')),
    ).toBeNull();
    expect(parseProcessStat('')).toBeNull();
    expect(parseProcessStat('1 () S 0')).toBeNull();
  });
  it('reads VmRSS only, null for kernel threads', () => {
    expect(parseVmRss(virtualFs['/proc/1234/status']!)).toBe(10240 * 1024);
    expect(parseVmRss(virtualFs['/proc/2/status']!)).toBeNull();
  });
  it('reads the boot time', () => {
    expect(parseBootTime(virtualFs['/proc/stat']!)).toBe(BOOT);
    expect(parseBootTime('cpu 1')).toBeNull();
  });
});

describe('scan', () => {
  it('lists the readable processes with start times and skips a process that vanished', async () => {
    const result = await scanProcesses(readVirtual, pids);
    expect(Array.isArray(result)).toBe(true);
    if (!Array.isArray(result)) return;
    expect(result.map((p) => p.pid).sort((a, b) => a - b)).toEqual([
      2, 1234, 5678,
    ]);
    const service = result.find((p) => p.pid === 1234);
    expect(service).toEqual({
      pid: 1234,
      name: 'example-service',
      cpuSeconds: 1.5,
      memBytes: 10240 * 1024,
      startedAtMs: (BOOT + 50) * 1000,
    });
    expect(result.find((p) => p.pid === 2)?.memBytes).toBeNull();
  });

  it('only ever reads stat, status and the boot time', async () => {
    const reads: string[] = [];
    await scanProcesses(async (path) => {
      reads.push(path);
      return readVirtual(path);
    }, pids);
    for (const path of reads) {
      expect(path).toMatch(/^\/proc\/(?:stat|\d+\/(?:stat|status))$/);
    }
  });
});

describe('Linux process collectors', () => {
  const denied: ReadText = async () => {
    throw errnoError('EACCES');
  };
  const garbage: ReadText = async () => 'not a stat line\n';
  const deniedList = async () => {
    throw errnoError('EACCES');
  };
  const missingList = async () => {
    throw errnoError('ENOENT');
  };

  it('top collector meets the contract', async () => {
    await expectCollectorContract({
      healthy: () => createTopProcessesCollector(readVirtual, pids),
      permissionDenied: () => createTopProcessesCollector(denied, deniedList),
      malformed: () => createTopProcessesCollector(garbage, pids),
      missing: () => createTopProcessesCollector(readVirtual, missingList),
    });
  });
  it('inventory collector meets the contract', async () => {
    await expectCollectorContract({
      healthy: () => createProcessInventoryCollector(readVirtual, pids),
      permissionDenied: () =>
        createProcessInventoryCollector(denied, deniedList),
      malformed: () => createProcessInventoryCollector(garbage, pids),
      missing: () => createProcessInventoryCollector(readVirtual, missingList),
    });
  });
  it('reports denied access to every process entry as permission_denied', async () => {
    const result = await createTopProcessesCollector(denied, pids).collect();
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: 'permission_denied',
    });
  });
});

describe('ProcessNormalizer', () => {
  const proc = (
    pid: number,
    cpuSeconds: number | null,
    memBytes: number | null,
    name = `p${pid}`,
  ): RawProcess => ({
    pid,
    name,
    cpuSeconds,
    memBytes,
    startedAtMs: 1_000 * pid,
  });
  const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s));

  it('has no CPU list on the first reading, then ranks by CPU and by memory', () => {
    const n = new ProcessNormalizer(noopLogger);
    const first = n.top(
      at(0),
      ok([proc(1, 10, 500), proc(2, 20, 900), proc(3, 5, 100)]),
      2,
    );
    expect(first?.by_cpu).toEqual([]);
    expect(first?.by_memory.map((e) => e.pid)).toEqual([2, 1]);

    // 5 s later: pid 1 used 2.5 s (50%), pid 2 used 0.5 s (10%), pid 3 used 1 s (20%).
    const second = n.top(
      at(5),
      ok([proc(1, 12.5, 500), proc(2, 20.5, 900), proc(3, 6, 100)]),
      2,
    );
    expect(second?.by_cpu).toEqual([
      { pid: 1, name: 'p1', cpu_pct: 50, mem_bytes: 500 },
      { pid: 3, name: 'p3', cpu_pct: 20, mem_bytes: 100 },
    ]);
  });

  it('allows more than 100% on several cores and a processes with no CPU data stays null', () => {
    const n = new ProcessNormalizer(noopLogger);
    n.top(at(0), ok([proc(1, 0, 1), proc(2, null, 1)]), 5);
    const second = n.top(at(1), ok([proc(1, 2.5, 1), proc(2, null, 1)]), 5);
    expect(second?.by_cpu).toEqual([
      { pid: 1, name: 'p1', cpu_pct: 250, mem_bytes: 1 },
    ]);
  });

  it('treats a reused pid with a new start time as a new process', () => {
    const n = new ProcessNormalizer(noopLogger);
    n.top(at(0), ok([proc(1, 100, 1)]), 5);
    const reused: RawProcess = { ...proc(1, 0.5, 1), startedAtMs: 999_999 };
    expect(n.top(at(5), ok([reused]), 5)?.by_cpu).toEqual([]);
  });

  it('truncates names and caps lists at top_n and the contract maximum', () => {
    const n = new ProcessNormalizer(noopLogger);
    const many = Array.from({ length: 80 }, (_, i) =>
      proc(i + 1, i, i * 10, 'x'.repeat(400)),
    );
    n.top(at(0), ok(many), 100);
    const snapshot = n.top(
      at(5),
      ok(many.map((p) => ({ ...p, cpuSeconds: (p.cpuSeconds ?? 0) + 1 }))),
      100,
    );
    expect(snapshot?.by_cpu).toHaveLength(50);
    expect(snapshot?.by_memory).toHaveLength(50);
    expect(snapshot?.by_memory[0]?.name).toHaveLength(MAX_PROCESS_NAME_LENGTH);
  });

  it('builds a valid top-processes request', () => {
    const n = new ProcessNormalizer(noopLogger);
    const snapshot = n.top(at(0), ok([proc(1, 1, 1)]), 20);
    expect(
      topProcessesRequestSchema.safeParse({
        batch_id: '7c0b6f9e-2f0a-4d3e-9a55-0d1d2c3b4a5f',
        sent_at: at(1).toISOString(),
        reported_ip: '192.0.2.10',
        snapshots: [snapshot],
      }).success,
    ).toBe(true);
  });

  it('builds a valid inventory with start times and drops invalid entries', () => {
    const n = new ProcessNormalizer(noopLogger);
    const list = [
      proc(5, 1, 100),
      proc(3, 2, null),
      { ...proc(4, 1, 1), name: '' },
      proc(0, 1, 1),
    ];
    const inventory = n.inventory(at(0), ok(list));
    expect(inventory?.map((p) => p.pid)).toEqual([3, 5]);
    expect(inventory?.[0]).toMatchObject({
      mem_bytes: null,
      started_at: '1970-01-01T00:00:03.000Z',
    });
    expect(n.stats().dropped).toBe(2);
    expect(
      processInventoryRequestSchema.safeParse({
        batch_id: '7c0b6f9e-2f0a-4d3e-9a55-0d1d2c3b4a5f',
        captured_at: at(0).toISOString(),
        sent_at: at(1).toISOString(),
        reported_ip: '192.0.2.10',
        processes: inventory,
      }).success,
    ).toBe(true);
  });

  it('cuts an oversized inventory to the contract maximum, keeping the largest in memory', () => {
    const n = new ProcessNormalizer(noopLogger);
    const huge = Array.from({ length: MAX_INVENTORY_PROCESSES + 10 }, (_, i) =>
      proc(i + 1, 0, i),
    );
    const inventory = n.inventory(at(0), ok(huge));
    expect(inventory).toHaveLength(MAX_INVENTORY_PROCESSES);
    expect(inventory?.some((p) => p.pid === 1)).toBe(false);
    expect(n.stats().dropped).toBe(10);
  });

  it('returns nothing when the list is unavailable', () => {
    const n = new ProcessNormalizer(noopLogger);
    const failed = {
      status: 'unavailable',
      reason: 'permission_denied',
    } as const;
    expect(n.top(at(0), failed, 20)).toBeUndefined();
    expect(n.inventory(at(0), failed)).toBeUndefined();
  });

  it('carries no command line, environment, user or path fields', () => {
    const n = new ProcessNormalizer(noopLogger);
    const entry = n.inventory(at(0), ok([proc(1, 1, 1)]))?.[0];
    expect(Object.keys(entry ?? {}).sort()).toEqual([
      'cpu_pct',
      'mem_bytes',
      'name',
      'pid',
      'started_at',
    ]);
  });
});
