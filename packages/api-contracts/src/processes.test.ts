import { describe, expect, it } from 'vitest';
import {
  isWithinInventoryBodyLimit,
  parseProcessInventory,
  parseTopProcesses,
  processInventoryAckSchema,
  processInventoryContract,
  processInventoryRequestSchema,
  topProcessesAckSchema,
  topProcessesContract,
  topProcessesRequestSchema,
} from './index.js';

const BATCH_ID = '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11';
const AT = '2026-12-03T10:15:00.000Z';

const entry = (i: number, extra: Record<string, unknown> = {}) => ({
  pid: i + 1,
  name: `proc-${i}`,
  cpu_pct: 1.5,
  mem_bytes: 1_000_000,
  ...extra,
});
const list = (n: number) => Array.from({ length: n }, (_, i) => entry(i));
const snapshot = (n = 3, extra: Record<string, unknown> = {}) => ({
  sample_time: AT,
  by_cpu: list(n),
  by_memory: list(n),
  ...extra,
});
const topRequest = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: AT,
  reported_ip: '10.0.0.11',
  snapshots: [snapshot()],
  ...overrides,
});
const inventoryRequest = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: AT,
  reported_ip: '10.0.0.11',
  captured_at: AT,
  processes: [{ ...entry(0), started_at: AT }],
  ...overrides,
});

describe('A4 top processes', () => {
  it('is an agent POST under /api/v1/agent/processes', () => {
    expect(topProcessesContract.method).toBe('POST');
    expect(topProcessesContract.path).toBe('/api/v1/agent/processes/top');
    expect(topProcessesContract.auth).toBe('agent');
  });

  it('accepts a valid request, with nullable CPU and memory', () => {
    expect(parseTopProcesses(topRequest()).ok).toBe(true);
    const nulls = topRequest({
      snapshots: [
        {
          sample_time: AT,
          by_cpu: [entry(0, { cpu_pct: null, mem_bytes: null })],
          by_memory: [],
        },
      ],
    });
    expect(parseTopProcesses(nulls).ok).toBe(true);
  });

  // AC1
  it('rejects command_line, environment, user and path as unknown fields', () => {
    for (const field of [
      'command_line',
      'environment',
      'user',
      'path',
      'cmdline',
    ]) {
      const result = parseTopProcesses(
        topRequest({
          snapshots: [
            {
              sample_time: AT,
              by_cpu: [entry(0, { [field]: 'secret' })],
              by_memory: [],
            },
          ],
        }),
      );
      expect(result.ok, field).toBe(false);
      if (!result.ok) {
        expect(result.errors[0]).toMatchObject({
          path: `snapshots[0].by_cpu[0].${field}`,
          code: 'unrecognized_key',
        });
        expect(JSON.stringify(result)).not.toContain('secret');
      }
    }
  });

  // AC2
  it('rejects a list longer than the machine top-N with top_n_exceeded', () => {
    const result = parseTopProcesses(
      topRequest({ snapshots: [snapshot(21)] }),
      20,
    );
    expect(!result.ok && result.code).toBe('top_n_exceeded');
    expect(!result.ok && result.errors[0]?.path).toBe('snapshots[0].by_cpu');
    expect(
      parseTopProcesses(topRequest({ snapshots: [snapshot(20)] }), 20).ok,
    ).toBe(true);
    // A larger configured top-N is honoured, up to the hard cap of 50.
    expect(
      parseTopProcesses(topRequest({ snapshots: [snapshot(30)] }), 30).ok,
    ).toBe(true);
    expect(
      parseTopProcesses(topRequest({ snapshots: [snapshot(51)] }), 60).ok,
    ).toBe(false);
  });

  it('rejects more than 100 snapshots with batch_too_large and none with a validation error', () => {
    const many = Array.from({ length: 101 }, () => snapshot(1));
    expect(parseTopProcesses(topRequest({ snapshots: many })).ok).toBe(false);
    const result = parseTopProcesses(topRequest({ snapshots: many }));
    expect(!result.ok && result.code).toBe('batch_too_large');
    expect(
      parseTopProcesses(
        topRequest({
          snapshots: Array.from({ length: 100 }, () => snapshot(1)),
        }),
      ).ok,
    ).toBe(true);
    const none = parseTopProcesses(topRequest({ snapshots: [] }));
    expect(!none.ok && none.code).toBe('validation_failed');
  });

  // AC4
  it('rejects a negative CPU or memory value naming the field, and allows CPU above 100', () => {
    const negative = parseTopProcesses(
      topRequest({
        snapshots: [
          {
            sample_time: AT,
            by_cpu: [entry(0, { cpu_pct: -0.1 })],
            by_memory: [],
          },
        ],
      }),
    );
    expect(!negative.ok && negative.errors.map((e) => e.path)).toContain(
      'snapshots[0].by_cpu[0].cpu_pct',
    );
    const negativeMem = parseTopProcesses(
      topRequest({
        snapshots: [
          {
            sample_time: AT,
            by_cpu: [],
            by_memory: [entry(0, { mem_bytes: -1 })],
          },
        ],
      }),
    );
    expect(negativeMem.ok).toBe(false);
    // Multi-core hosts can legitimately exceed 100 % (contracts.md A4).
    const multi = parseTopProcesses(
      topRequest({
        snapshots: [
          {
            sample_time: AT,
            by_cpu: [entry(0, { cpu_pct: 380 })],
            by_memory: [],
          },
        ],
      }),
    );
    expect(multi.ok).toBe(true);
  });

  it('rejects an invalid pid or name', () => {
    for (const bad of [
      { pid: 0 },
      { pid: 1.5 },
      { name: '' },
      { name: 'x'.repeat(256) },
    ]) {
      const result = parseTopProcesses(
        topRequest({
          snapshots: [
            { sample_time: AT, by_cpu: [entry(0, bad)], by_memory: [] },
          ],
        }),
      );
      expect(result.ok).toBe(false);
    }
  });

  // AC5
  it('requires batch_id and sent_at, and acknowledges with already_accepted', () => {
    expect(
      topProcessesRequestSchema.safeParse({
        ...topRequest(),
        batch_id: undefined,
      }).success,
    ).toBe(false);
    expect(
      topProcessesRequestSchema.safeParse({
        ...topRequest(),
        sent_at: undefined,
      }).success,
    ).toBe(false);
    expect(
      topProcessesAckSchema.safeParse({
        batch_id: BATCH_ID,
        already_accepted: true,
        accepted: 1,
        duplicate_samples: 0,
        server_time: AT,
      }).success,
    ).toBe(true);
  });

  it('has no machine_id or agent_id', () => {
    expect(parseTopProcesses({ ...topRequest(), machine_id: 'x' }).ok).toBe(
      false,
    );
    expect(parseTopProcesses({ ...topRequest(), agent_id: BATCH_ID }).ok).toBe(
      false,
    );
  });
});

describe('A5 process inventory', () => {
  it('is an agent POST under /api/v1/agent/processes', () => {
    expect(processInventoryContract.path).toBe(
      '/api/v1/agent/processes/inventory',
    );
    expect(processInventoryContract.auth).toBe('agent');
  });

  it('accepts a valid inventory, including an empty one and a null start time', () => {
    expect(parseProcessInventory(inventoryRequest()).ok).toBe(true);
    expect(parseProcessInventory(inventoryRequest({ processes: [] })).ok).toBe(
      true,
    );
    expect(
      parseProcessInventory(
        inventoryRequest({ processes: [{ ...entry(0), started_at: null }] }),
      ).ok,
    ).toBe(true);
  });

  // AC1
  it('rejects command_line, environment and user as unknown fields', () => {
    for (const field of ['command_line', 'environment', 'user']) {
      const result = parseProcessInventory(
        inventoryRequest({
          processes: [{ ...entry(0), started_at: AT, [field]: 'x' }],
        }),
      );
      expect(result.ok, field).toBe(false);
    }
  });

  // AC3
  it('rejects more than 5000 processes with batch_too_large and knows the 2 MiB body limit', () => {
    const big = Array.from({ length: 5001 }, (_, i) => entry(i));
    const result = parseProcessInventory(inventoryRequest({ processes: big }));
    expect(!result.ok && result.code).toBe('batch_too_large');
    expect(
      parseProcessInventory(inventoryRequest({ processes: big.slice(0, 5000) }))
        .ok,
    ).toBe(true);
    expect(isWithinInventoryBodyLimit(2 * 1024 * 1024)).toBe(true);
    expect(isWithinInventoryBodyLimit(2 * 1024 * 1024 + 1)).toBe(false);
  });

  // AC4
  it('rejects a negative CPU naming the field', () => {
    const result = parseProcessInventory(
      inventoryRequest({
        processes: [{ ...entry(0, { cpu_pct: -5 }), started_at: AT }],
      }),
    );
    expect(!result.ok && result.errors.map((e) => e.path)).toContain(
      'processes[0].cpu_pct',
    );
  });

  // AC5
  it('requires batch_id, sent_at and captured_at, and acknowledges the process count', () => {
    for (const missing of ['batch_id', 'sent_at', 'captured_at']) {
      expect(
        processInventoryRequestSchema.safeParse({
          ...inventoryRequest(),
          [missing]: undefined,
        }).success,
        missing,
      ).toBe(false);
    }
    expect(
      processInventoryAckSchema.safeParse({
        batch_id: BATCH_ID,
        already_accepted: false,
        process_count: 1,
        server_time: AT,
      }).success,
    ).toBe(true);
  });

  it('rejects timestamps that are not UTC with milliseconds', () => {
    expect(
      parseProcessInventory(
        inventoryRequest({ captured_at: '2026-12-03T10:15:00Z' }),
      ).ok,
    ).toBe(false);
    expect(
      parseProcessInventory(
        inventoryRequest({
          processes: [{ ...entry(0), started_at: '2026-12-03 10:15:00' }],
        }),
      ).ok,
    ).toBe(false);
  });

  it('rejects a non-object body', () => {
    expect(parseProcessInventory(null).ok).toBe(false);
    expect(parseTopProcesses('x').ok).toBe(false);
  });
});
