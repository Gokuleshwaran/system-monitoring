import { describe, expect, it } from 'vitest';
import {
  processInventoryRequestSchema,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { ProcessNormalizer } from '../../normalize/processes.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { loadFixture } from '../../testing/fixtures.js';
import type { HostRunner } from './disk-network.js';
import { PowerShellHost } from './powershell-host.js';
import type { HostResult } from './powershell-host.js';
import {
  PROCESS_INVENTORY_SCRIPT,
  PROCESS_TOP_SCRIPT,
  createProcessInventoryCollector,
  createTopProcessesCollector,
  parseProcessTable,
} from './processes.js';

const host = (result: HostResult): HostRunner => ({ run: async () => result });
const table = loadFixture('windows/process-table.tsv');
const healthy = host({ ok: true, json: table });
const denied = host({ ok: false, reason: 'permission_denied' });
const wrongShape = host({
  ok: true,
  json: loadFixture('windows/process-table-malformed.txt'),
});
const missing = host({ ok: false, reason: 'unsupported' });

describe('parseProcessTable', () => {
  it('reads the table, skipping the idle process and keeping unknown values as null', () => {
    const list = parseProcessTable(table);
    expect(list?.map((p) => p.pid)).toEqual([4, 1234, 5678, 9012]);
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
    expect(list?.find((p) => p.pid === 5678)?.name).toBe('example app');
  });
  it('accepts an empty table', () => {
    expect(parseProcessTable('')).toEqual([]);
  });
  it('rejects output that is not a process table', () => {
    expect(
      parseProcessTable(loadFixture('windows/process-table-malformed.txt')),
    ).toBeNull();
    expect(parseProcessTable({ unexpected: true })).toBeNull();
    expect(parseProcessTable(null)).toBeNull();
  });
  it('skips single bad rows without losing the rest', () => {
    const list = parseProcessTable('8\tok\t-3\t100\t\n9\t\t1\t1\t\nx\ty\n');
    expect(list).toEqual([
      {
        pid: 8,
        name: 'ok',
        cpuSeconds: null,
        memBytes: 100,
        startedAtMs: null,
      },
    ]);
  });
  it('queries only pid, name, CPU, working set and start time', () => {
    for (const script of [PROCESS_TOP_SCRIPT, PROCESS_INVENTORY_SCRIPT]) {
      expect(script.body).not.toMatch(/[\r\n]/);
      expect(script.body).toMatch(/GetProcesses/);
      expect(script.body).not.toMatch(
        /CommandLine|\.Path|UserName|Environment|MainModule|Modules|Owner|FileName/i,
      );
    }
    expect(PROCESS_TOP_SCRIPT.body).not.toMatch(/StartTime/);
    expect(PROCESS_INVENTORY_SCRIPT.body).toMatch(/StartTime/);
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
        json: `1\tbusy\t${10 + extra}\t100\t2026-12-04T08:00:00.0000000Z\n2\tidle\t5\t900\t\n`,
      }),
    };
    const collector = createTopProcessesCollector(live);
    const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s));
    normalizer.top(at(0), await collector.collect(), 20);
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
  it('lists real processes with names only, with and without start times', async () => {
    const real = new PowerShellHost();
    try {
      const inventory = await createProcessInventoryCollector(real).collect();
      const top = await createTopProcessesCollector(real).collect();
      expect(inventory.status).toBe('ok');
      expect(top.status).toBe('ok');
      if (inventory.status !== 'ok' || top.status !== 'ok') return;
      expect(inventory.value.length).toBeGreaterThan(10);
      expect(
        inventory.value.filter((p) => p.startedAtMs !== null).length,
      ).toBeGreaterThan(0);
      expect(top.value.every((p) => p.startedAtMs === null)).toBe(true);
      for (const process of inventory.value) {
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
