import { describe, expect, it } from 'vitest';
import {
  deviceSampleSchema,
  fastSampleSchema,
  slowSampleSchema,
} from '@smd/api-contracts';
import { createLinuxAdapter } from '../collectors/linux/index.js';
import { createWindowsAdapter } from '../collectors/windows/index.js';
import type { CollectorResult } from '../collectors/types.js';
import { ok, unavailable } from '../collectors/types.js';
import { noopLogger } from '../logging/types.js';
import type { GroupResult } from '../scheduler/collector-tasks.js';
import { COLLECTOR_ROLES, SampleAssembler, roleOf } from './assembler.js';
import type { Assembled } from './assembler.js';

const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s));
const group = (
  name: GroupResult['group'],
  seconds: number,
  results: Record<string, CollectorResult<unknown>>,
): GroupResult => ({
  group: name,
  sampleTime: at(seconds),
  monotonicMs: seconds * 1000,
  results: new Map(Object.entries(results)),
});

function setup() {
  const out: Assembled[] = [];
  const assembler = new SampleAssembler({
    logger: noopLogger,
    emit: (o) => out.push(o),
    getTopN: () => 20,
  });
  return { assembler, out };
}

const cpu = (busy: number, idle: number) =>
  ok({ user: busy, system: 0, idle, total: busy + idle });
const memory = ok({ totalBytes: 1000, availableBytes: 400 });
const gpu = ok({
  vendor: 'nvidia',
  driverVersion: '555.10',
  devices: [
    { device: 'GPU 0 Example', utilPct: 40, memUsedBytes: 10, tempC: 50 },
  ],
});
const volumes = ok([{ device: 'sda1', usedBytes: 60, totalBytes: 100 }]);

describe('every collector has a role the assembler understands', () => {
  it.each([
    ['linux', createLinuxAdapter()],
    ['windows', createWindowsAdapter()],
  ])('%s adapter', (_name, adapter) => {
    const roles = adapter.collectors.map((c) => roleOf(c.id));
    for (const role of roles) expect(COLLECTOR_ROLES).toContain(role);
    // The same set of roles on both platforms, each once.
    expect(new Set(roles).size).toBe(roles.length);
    expect([...roles].sort()).toEqual([...COLLECTOR_ROLES].sort());
    adapter.close?.();
  });
});

describe('SampleAssembler', () => {
  it('emits a valid fast sample per cycle, rate-less the first time', () => {
    const { assembler, out } = setup();
    assembler.handle(
      group('fast', 0, { 'x.cpu': cpu(10, 90), 'x.memory': memory }),
    );
    assembler.handle(
      group('fast', 2, { 'x.cpu': cpu(30, 170), 'x.memory': memory }),
    );
    const samples = out.flatMap((o) => (o.kind === 'fast' ? [o.sample] : []));
    expect(samples).toHaveLength(2);
    expect(samples[0]?.cpu_pct).toBeNull();
    expect(samples[1]?.cpu_pct).toBe(20);
    for (const sample of samples) {
      expect(fastSampleSchema.safeParse(sample).success).toBe(true);
    }
  });

  it('shares volumes and GPU readings between the slow and device samples', () => {
    const { assembler, out } = setup();
    const slowResults = (n: number) => ({
      'x.gpu': gpu,
      'x.disk_io': ok({ readBytes: n, writeBytes: n }),
      'x.net': ok({ rxBytes: n, txBytes: n }),
    });
    assembler.handle(group('slow', 0, slowResults(0)));
    assembler.handle(
      group('devices', 0, {
        'x.volumes': volumes,
        'x.nics': ok([{ device: 'eth0', rxBytes: 0, txBytes: 0 }]),
      }),
    );
    assembler.handle(group('slow', 5, slowResults(5000)));
    const slow = out.filter((o) => o.kind === 'slow');
    // The first slow sample has no volumes yet; the second uses the latest ones.
    expect(slow[0]).toMatchObject({
      sample: { disk_used_pct_max: null, gpu_util_pct: 40 },
    });
    expect(slow[1]).toMatchObject({
      sample: { disk_used_pct_max: 60, net_rx_bps: 1000 },
    });
    for (const o of slow)
      expect(slowSampleSchema.safeParse(o.sample).success).toBe(true);
    const devices = out.find((o) => o.kind === 'devices');
    expect(
      devices?.kind === 'devices' && devices.samples.map((s) => s.kind).sort(),
    ).toEqual(['disk', 'gpu']);
    if (devices?.kind === 'devices') {
      for (const s of devices.samples)
        expect(deviceSampleSchema.safeParse(s).success).toBe(true);
    }
  });

  it('keeps going when one collector is unavailable, and counts the results', () => {
    const { assembler, out } = setup();
    assembler.handle(
      group('slow', 0, {
        'x.gpu': unavailable('unsupported'),
        'x.disk_io': unavailable('permission_denied'),
        'x.net': ok({ rxBytes: 1, txBytes: 1 }),
      }),
    );
    assembler.handle(
      group('slow', 5, {
        'x.gpu': unavailable('unsupported'),
        'x.disk_io': unavailable('error'),
        'x.net': ok({ rxBytes: 6, txBytes: 6 }),
      }),
    );
    expect(out.filter((o) => o.kind === 'slow')).toHaveLength(1);
    const counts = assembler.resultCounts();
    expect(counts['gpu']).toMatchObject({ unsupported: 2, ok: 0 });
    expect(counts['disk_io']).toMatchObject({ permission_denied: 1, error: 1 });
    expect(assembler.capabilities.heartbeatCapabilities().gpu_status).toBe(
      'unsupported',
    );
  });

  it('treats a missing role as unsupported', () => {
    const { assembler, out } = setup();
    assembler.handle(group('fast', 0, { 'x.cpu': cpu(1, 1) }));
    assembler.handle(group('fast', 2, { 'x.cpu': cpu(2, 3) }));
    expect(out.length).toBeGreaterThan(0);
    expect(assembler.capabilities.get('memory')?.status).toBe('unsupported');
  });

  it('builds top snapshots, inventory and the system details', () => {
    const { assembler, out } = setup();
    const list = (n: number) =>
      ok([
        { pid: 1, name: 'a', cpuSeconds: n, memBytes: 10, startedAtMs: 1000 },
        { pid: 2, name: 'b', cpuSeconds: 0, memBytes: 20, startedAtMs: 2000 },
      ]);
    assembler.handle(group('top_processes', 0, { 'x.processes_top': list(0) }));
    assembler.handle(
      group('top_processes', 5, { 'x.processes_top': list(2.5) }),
    );
    assembler.handle(
      group('inventory', 5, { 'x.processes_inventory': list(1) }),
    );
    assembler.handle(group('system', 0, { 'x.system': ok({ arch: 'x64' }) }));
    const tops = out.flatMap((o) => (o.kind === 'top' ? [o.snapshot] : []));
    expect(tops).toHaveLength(2);
    expect(tops[1]?.by_cpu[0]).toMatchObject({ pid: 1, cpu_pct: 50 });
    const inventory = out.find((o) => o.kind === 'inventory');
    expect(inventory?.kind === 'inventory' && inventory.processes).toHaveLength(
      2,
    );
    expect(assembler.hostInfo).toEqual({ arch: 'x64' });
    expect(assembler.capabilities.get('processes')?.status).toBe('supported');
  });

  it('emits nothing for an unavailable process list or system query', () => {
    const { assembler, out } = setup();
    assembler.handle(
      group('top_processes', 0, {
        'x.processes_top': unavailable('permission_denied'),
      }),
    );
    assembler.handle(
      group('inventory', 0, { 'x.processes_inventory': unavailable('error') }),
    );
    assembler.handle(group('system', 0, { 'x.system': unavailable('error') }));
    expect(out).toEqual([]);
    expect(assembler.hostInfo).toBeUndefined();
  });
});
