import { describe, expect, it } from 'vitest';
import {
  processInventoryRequestSchema,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { ProcessNormalizer } from '../../normalize/processes.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { loadJsonFixture } from '../../testing/fixtures.js';
import type { HostRunner } from './disk-network.js';
import { PowerShellHost } from './powershell-host.js';
import type { HostResult } from './powershell-host.js';
import {
  PROCESS_LIST_SCRIPT,
  createProcessInventoryCollector,
  createTopProcessesCollector,
  parseProcessList,
} from './processes.js';

const host = (result: HostResult): HostRunner => ({ run: async () => result });
const healthy = host({
  ok: true,
  json: loadJsonFixture('windows/process-list.json'),
});
const denied = host({ ok: false, reason: 'permission_denied' });
const wrongShape = host({
  ok: true,
  json: loadJsonFixture('windows/process-list-wrong-shape.json'),
});
const missing = host({ ok: false, reason: 'unsupported' });

describe('parseProcessList', () => {
  it('reads the list, keeping unknown CPU and start time as null', () => {
    const list = parseProcessList(loadJsonFixture('windows/process-list.json'));
    expect(list).toHaveLength(4);
    expect(list?.find((p) => p.pid === 1234)).toEqual({
      pid: 1234,
      name: 'example-service',
      cpuSeconds: 35.25,
      memBytes: 104857600,
      startedAtMs: Date.UTC(2026, 11, 4, 8, 0, 0),
    });
    expect(list?.find((p) => p.pid === 9012)).toMatchObject({
      cpuSeconds: null,
      startedAtMs: null,
    });
  });
  it('accepts a single object and an empty result', () => {
    expect(
      parseProcessList(loadJsonFixture('windows/process-list-single.json')),
    ).toHaveLength(1);
    expect(parseProcessList(null)).toEqual([]);
    expect(parseProcessList([])).toEqual([]);
  });
  it('rejects output that is not a process list', () => {
    expect(
      parseProcessList(
        loadJsonFixture('windows/process-list-wrong-shape.json'),
      ),
    ).toBeNull();
    expect(parseProcessList('text')).toBeNull();
    expect(parseProcessList([{ Id: 'x', Name: null, Cpu: -1 }])).toBeNull();
  });
  it('skips single bad rows without losing the rest', () => {
    const list = parseProcessList([
      { Id: 0, Name: 'Idle' },
      { Id: 7, Name: '' },
      { Id: 8, Name: 'ok', Cpu: -3, WorkingSet: 'x' },
    ]);
    expect(list).toEqual([
      {
        pid: 8,
        name: 'ok',
        cpuSeconds: null,
        memBytes: null,
        startedAtMs: null,
      },
    ]);
  });
  it('queries only pid, name, CPU, working set and start time', () => {
    expect(PROCESS_LIST_SCRIPT.body).not.toMatch(/[\r\n]/);
    expect(PROCESS_LIST_SCRIPT.body).toMatch(/^Get-Process/);
    expect(PROCESS_LIST_SCRIPT.body).not.toMatch(
      /CommandLine|Path|UserName|Environment|MainModule|Modules|Owner/i,
    );
  });
});

describe('Windows process collectors', () => {
  it('top collector meets the contract', async () => {
    await expectCollectorContract({
      healthy: () => createTopProcessesCollector(healthy),
      permissionDenied: () => createTopProcessesCollector(denied),
      malformed: () => createTopProcessesCollector(wrongShape),
      missing: () => createTopProcessesCollector(missing),
    });
  });
  it('inventory collector meets the contract', async () => {
    await expectCollectorContract({
      healthy: () => createProcessInventoryCollector(healthy),
      permissionDenied: () => createProcessInventoryCollector(denied),
      malformed: () => createProcessInventoryCollector(wrongShape),
      missing: () => createProcessInventoryCollector(missing),
    });
  });
});

describe('through the process normalizer', () => {
  it('builds valid top and inventory payloads', async () => {
    const normalizer = new ProcessNormalizer(noopLogger);
    let extra = 0;
    const live: HostRunner = {
      run: async () => ({
        ok: true,
        json: [
          {
            Id: 1,
            Name: 'busy',
            Cpu: 10 + extra,
            WorkingSet: 100,
            Start: '2026-12-04T08:00:00.0000000Z',
          },
          { Id: 2, Name: 'idle', Cpu: 5, WorkingSet: 900, Start: null },
        ],
      }),
    };
    const collector = createTopProcessesCollector(live);
    const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s));
    await normalizer.top(at(0), await collector.collect(), 20);
    extra = 2.5;
    const snapshot = normalizer.top(at(5), await collector.collect(), 20);
    expect(snapshot?.by_cpu[0]).toMatchObject({ pid: 1, cpu_pct: 50 });
    expect(snapshot?.by_memory[0]).toMatchObject({ pid: 2 });
    expect(
      topProcessesRequestSchema.safeParse({
        batch_id: '7c0b6f9e-2f0a-4d3e-9a55-0d1d2c3b4a5f',
        sent_at: at(6).toISOString(),
        reported_ip: '192.0.2.10',
        snapshots: [snapshot],
      }).success,
    ).toBe(true);

    const inventory = normalizer.inventory(
      at(30),
      await createProcessInventoryCollector(live).collect(),
    );
    expect(inventory).toHaveLength(2);
    expect(inventory?.find((p) => p.pid === 1)?.started_at).toBe(
      '2026-12-04T08:00:00.000Z',
    );
    expect(inventory?.find((p) => p.pid === 2)?.started_at).toBeNull();
    expect(
      processInventoryRequestSchema.safeParse({
        batch_id: '7c0b6f9e-2f0a-4d3e-9a55-0d1d2c3b4a5f',
        sent_at: at(31).toISOString(),
        reported_ip: '192.0.2.10',
        captured_at: at(30).toISOString(),
        processes: inventory,
      }).success,
    ).toBe(true);
  });
});

describe.skipIf(process.platform !== 'win32')('real Windows host', () => {
  it('lists real processes with names only', async () => {
    const real = new PowerShellHost();
    try {
      const result = await createProcessInventoryCollector(real).collect();
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.value.length).toBeGreaterThan(10);
      const withStart = result.value.filter((p) => p.startedAtMs !== null);
      expect(withStart.length).toBeGreaterThan(0);
      for (const process of result.value) {
        expect(Object.keys(process).sort()).toEqual([
          'cpuSeconds',
          'memBytes',
          'name',
          'pid',
          'startedAtMs',
        ]);
        expect(process.name).not.toMatch(/[\\/]/);
      }
    } finally {
      real.close();
    }
  }, 60_000);
});
