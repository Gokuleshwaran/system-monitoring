import {
  processInventoryRequestSchema,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateMachines } from './machines.js';
import { processInventory, topSnapshot } from './processes.js';
import { assertSyntheticOnly } from './safety.js';

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const machines = generateMachines({ count: 20, seed: 4, windowsShare: 0.5 });

describe('topSnapshot', () => {
  it('is accepted by the real A4 schema and sorted by CPU and by memory', () => {
    for (const m of machines) {
      const snap = topSnapshot(m, T0);
      const body = {
        batch_id: randomUUID(),
        sent_at: new Date(T0).toISOString(),
        reported_ip: m.ip,
        snapshots: [snap],
      };
      const parsed = topProcessesRequestSchema.safeParse(body);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(snap.by_cpu).toHaveLength(20);
      const cpu = snap.by_cpu.map((p) => p.cpu_pct ?? 0);
      expect(cpu).toEqual([...cpu].sort((a, b) => b - a));
      const mem = snap.by_memory.map((p) => p.mem_bytes ?? 0);
      expect(mem).toEqual([...mem].sort((a, b) => b - a));
    }
  });
  it('is repeatable for a time and changes with it, and honors topN', () => {
    const m = machines[0]!;
    expect(topSnapshot(m, T0)).toEqual(topSnapshot(m, T0));
    expect(topSnapshot(m, T0)).not.toEqual(topSnapshot(m, T0 + 5000));
    expect(topSnapshot(m, T0, 5).by_cpu).toHaveLength(5);
  });
});

describe('processInventory', () => {
  it('is accepted by the real A5 schema, with unique pids and no secrets', () => {
    for (const m of machines) {
      const list = processInventory(m, T0, 150);
      const body = {
        batch_id: randomUUID(),
        sent_at: new Date(T0).toISOString(),
        reported_ip: m.ip,
        captured_at: new Date(T0).toISOString(),
        processes: list,
      };
      const parsed = processInventoryRequestSchema.safeParse(body);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(new Set(list.map((p) => p.pid)).size).toBe(150);
      assertSyntheticOnly(body);
    }
  });
});
