import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseMetricsBatch,
  parseProcessInventory,
  parseTopProcesses,
} from '@smd/api-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Assembled } from '../assemble/assembler.js';
import { openQueue } from '../queue/index.js';
import type { NewSample, QueueStore } from '../queue/index.js';
import {
  BatchBuilder,
  STREAM_PATHS,
  buildRequest,
  createQueueSink,
  limitsFor,
} from './index.js';

let dir: string;
let store: QueueStore;
const IP = '10.0.0.11';
const T0 = Date.parse('2026-12-04T10:00:00.002Z');
const iso = (ms: number): string => new Date(ms).toISOString();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smd-batch-'));
  store = openQueue({ dir });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const fast = (ms: number, ip = IP): NewSample => ({
  kind: 'fast',
  sampleTime: ms,
  ip,
  body: { sample_time: iso(ms), cpu_pct: 12.5, mem_used_bytes: 1000 },
});
const slow = (ms: number): NewSample => ({
  kind: 'slow',
  sampleTime: ms,
  ip: IP,
  body: { sample_time: iso(ms), net_rx_bps: 20000, gpu_util_pct: null },
});
const disk = (ms: number): NewSample => ({
  kind: 'devices',
  sampleTime: ms,
  ip: IP,
  body: {
    sample_time: iso(ms),
    kind: 'disk',
    device: '/',
    used_bytes: 10,
    total_bytes: 100,
  },
});
const many = (count: number, make = fast): NewSample[] =>
  Array.from({ length: count }, (_, index) => make(T0 + index * 2000));

/** Drains a stream the way the delivery loop will: take the next batch, acknowledge it. */
function drain(builder: BatchBuilder, stream: 'metrics' | 'top' | 'inventory') {
  const batches = [];
  for (;;) {
    const batch = builder.next(stream, IP);
    if (batch === null) return batches;
    batches.push(batch);
    expect(store.acknowledgeBatch(batch.batchId)).toBe(true);
  }
}

describe('splitting by count (AC1)', () => {
  it('never puts more than 500 samples in a batch and loses none', () => {
    store.appendSamples(many(1203));
    const batches = drain(new BatchBuilder(store), 'metrics');
    expect(batches.map((batch) => batch.items.length)).toEqual([500, 500, 203]);
    const times = batches.flatMap((batch) =>
      batch.items.map((item) => item.sampleTime),
    );
    expect(times).toHaveLength(1203);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(batches.map((batch) => batch.batchId)).size).toBe(3);
  });

  it('counts fast, slow and device samples together toward the 500', () => {
    store.appendSamples([...many(300), ...many(300, slow), ...many(10, disk)]);
    const sizes = drain(new BatchBuilder(store), 'metrics').map(
      (batch) => batch.items.length,
    );
    expect(sizes).toEqual([500, 110]);
  });

  it('puts exactly 500 in one batch and 501 in two', () => {
    store.appendSamples(many(500));
    expect(drain(new BatchBuilder(store), 'metrics')).toHaveLength(1);
    store.appendSamples(many(501));
    expect(
      drain(new BatchBuilder(store), 'metrics').map((b) => b.items.length),
    ).toEqual([500, 1]);
  });
});

describe('splitting by size (AC1)', () => {
  it('stops before the body budget and still takes one oversized row alone', () => {
    const big = (ms: number): NewSample => ({
      kind: 'fast',
      sampleTime: ms,
      ip: IP,
      body: { sample_time: iso(ms), filler: 'x'.repeat(100_000) },
    });
    store.appendSamples(many(30, big));
    const sizes = drain(new BatchBuilder(store), 'metrics').map(
      (batch) => batch.items.length,
    );
    expect(sizes.slice(0, 3)).toEqual([9, 9, 9]);
    expect(sizes.reduce((sum, count) => sum + count, 0)).toBe(30);
    expect(limitsFor('metrics').maxBodyBytes).toBeLessThan(1024 * 1024);

    const huge: NewSample = {
      kind: 'fast',
      sampleTime: T0,
      ip: IP,
      body: { filler: 'y'.repeat(1_000_000) },
    };
    store.appendSamples([huge, fast(T0 + 2000)]);
    expect(
      drain(new BatchBuilder(store), 'metrics').map((b) => b.items.length),
    ).toEqual([1, 1]);
  });
});

describe('frozen, idempotent batches (AC2)', () => {
  it('returns the same batch until it is acknowledged, whatever arrives meanwhile', () => {
    store.appendSamples(many(5));
    const builder = new BatchBuilder(store);
    const first = builder.next('metrics', IP);
    store.appendSamples(
      many(5).map((s) => ({ ...s, sampleTime: s.sampleTime + 1e7 })),
    );
    const again = builder.next('metrics', IP);
    expect(again?.batchId).toBe(first?.batchId);
    expect(again?.items).toEqual(first?.items);
    expect(again?.items).toHaveLength(5);
  });

  it('survives a restart with the same batch id and contents', () => {
    store.appendSamples(many(7));
    const before = new BatchBuilder(store).next('metrics', IP);
    store.close();
    store = openQueue({ dir });
    const after = new BatchBuilder(store).next('metrics', IP);
    expect(after).toEqual(before);
  });

  it('gives every batch a UUID and a local increasing sequence that survives deletes and restarts', () => {
    store.appendSamples(many(1100));
    const builder = new BatchBuilder(store);
    const first = builder.next('metrics', IP);
    expect(first?.batchId).toMatch(/^[0-9a-f-]{36}$/);
    store.acknowledgeBatch(first?.batchId ?? '');
    store.close();
    store = openQueue({ dir });
    const second = new BatchBuilder(store).next('metrics', IP);
    expect(second?.seq).toBeGreaterThan(first?.seq ?? Infinity);
  });

  it('keeps each sample time and body exactly as collected', () => {
    store.appendSamples([fast(T0)]);
    const batch = new BatchBuilder(store).next('metrics', IP);
    expect(batch?.items[0]?.sampleTime).toBe(T0);
    expect(batch?.items[0]?.body).toEqual({
      sample_time: '2026-12-04T10:00:00.002Z',
      cpu_pct: 12.5,
      mem_used_bytes: 1000,
    });
    expect(batch?.firstSampleTime).toBe(T0);
  });

  it('returns null when nothing is pending and false for an unknown acknowledgement', () => {
    expect(new BatchBuilder(store).next('metrics', IP)).toBeNull();
    expect(store.acknowledgeBatch(randomUUID())).toBe(false);
  });
});

describe('independent streams (AC3)', () => {
  it('keeps metrics, top and inventory apart', () => {
    store.appendSamples(many(3));
    store.enqueueSnapshot({
      kind: 'top',
      sampleTime: T0,
      ip: IP,
      body: { sample_time: iso(T0), by_cpu: [], by_memory: [] },
    });
    store.enqueueSnapshot({
      kind: 'inventory',
      sampleTime: T0,
      ip: IP,
      body: { captured_at: iso(T0), processes: [] },
    });
    const builder = new BatchBuilder(store);
    const metrics = builder.next('metrics', IP);
    const top = builder.next('top', IP);
    const inventory = builder.next('inventory', IP);
    expect(metrics?.items.map((item) => item.kind)).toEqual([
      'fast',
      'fast',
      'fast',
    ]);
    expect(top?.items.map((item) => item.kind)).toEqual(['top']);
    expect(inventory?.items.map((item) => item.kind)).toEqual(['inventory']);
    expect(
      new Set([metrics?.batchId, top?.batchId, inventory?.batchId]).size,
    ).toBe(3);
    // Acknowledging one stream leaves the others alone.
    store.acknowledgeBatch(top?.batchId ?? '');
    expect(builder.next('metrics', IP)?.batchId).toBe(metrics?.batchId);
    expect(builder.next('inventory', IP)?.batchId).toBe(inventory?.batchId);
    expect(builder.next('top', IP)).toBeNull();
  });

  it('replaces an unsent snapshot with the newest, and never touches a frozen one', () => {
    const top = (ms: number) => ({
      kind: 'top' as const,
      sampleTime: ms,
      ip: IP,
      body: { sample_time: iso(ms), by_cpu: [], by_memory: [] },
    });
    store.enqueueSnapshot(top(T0));
    store.enqueueSnapshot(top(T0 + 5000));
    store.enqueueSnapshot(top(T0 + 10_000));
    const builder = new BatchBuilder(store);
    const frozen = builder.next('top', IP);
    expect(frozen?.items.map((item) => item.sampleTime)).toEqual([T0 + 10_000]);
    store.enqueueSnapshot(top(T0 + 15_000));
    expect(builder.next('top', IP)?.batchId).toBe(frozen?.batchId);
    store.acknowledgeBatch(frozen?.batchId ?? '');
    expect(
      builder.next('top', IP)?.items.map((item) => item.sampleTime),
    ).toEqual([T0 + 15_000]);
  });
});

describe('one IP per batch (decision P, option C)', () => {
  it('never mixes IPs and holds the rows of another IP', () => {
    store.appendSamples([
      fast(T0, '10.0.0.11'),
      fast(T0 + 2000, '10.0.0.11'),
      fast(T0 + 4000, '10.0.0.12'),
    ]);
    const builder = new BatchBuilder(store);
    const current = builder.next('metrics', '10.0.0.12');
    expect(current?.ip).toBe('10.0.0.12');
    expect(current?.items).toHaveLength(1);
    const old = builder.next('metrics', '10.0.0.11');
    expect(old?.ip).toBe('10.0.0.11');
    expect(old?.items).toHaveLength(2);
    expect(builder.next('metrics', '10.0.0.99')).toBeNull();
    // Nothing was rewritten: the held rows still carry their collection-time IP.
    expect(store.stats().pendingSamples).toBe(0);
    expect(store.stats().batchCount).toBe(2);
  });
});

describe('contract validation (AC4)', () => {
  const sentAt = new Date('2026-12-04T10:00:05.000Z');
  const now = new Date('2026-12-04T10:00:06.000Z');

  it('builds a metrics request the API contract accepts', () => {
    store.appendSamples([fast(T0), slow(T0), disk(T0)]);
    const batch = new BatchBuilder(store).next('metrics', IP);
    const built = buildRequest(batch as NonNullable<typeof batch>, { sentAt });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.path).toBe(STREAM_PATHS.metrics);
    expect(built.bodyBytes).toBe(Buffer.byteLength(built.bodyText));
    const body = JSON.parse(built.bodyText) as Record<string, unknown>;
    expect(body).toMatchObject({
      batch_id: batch?.batchId,
      sent_at: '2026-12-04T10:00:05.000Z',
      reported_ip: IP,
    });
    expect(parseMetricsBatch(body, now).ok).toBe(true);
    expect(built.itemCount).toBe(3);
  });

  it('adds collected_ip only when it differs from reported_ip, and the result still satisfies the contract', () => {
    store.appendSamples([fast(T0, '10.0.0.9')]);
    const held = new BatchBuilder(store).nextHeld('metrics', IP);
    expect(held?.ip).toBe('10.0.0.9');
    const sendHeld = buildRequest(held as NonNullable<typeof held>, {
      sentAt,
      reportedIp: IP,
      collectedIp: '10.0.0.9',
    });
    expect(sendHeld.ok).toBe(true);
    if (!sendHeld.ok) return;
    const body = JSON.parse(sendHeld.bodyText) as Record<string, unknown>;
    expect(body['reported_ip']).toBe(IP);
    expect(body['collected_ip']).toBe('10.0.0.9');
    expect(parseMetricsBatch(body, now).ok).toBe(true);

    // The same IP twice is no news: the field stays out, so a current-IP request is byte-for-byte as before.
    const same = buildRequest(held as NonNullable<typeof held>, {
      sentAt,
      reportedIp: '10.0.0.9',
      collectedIp: '10.0.0.9',
    });
    expect(same.ok && JSON.parse(same.bodyText)).not.toHaveProperty(
      'collected_ip',
    );
    const plain = buildRequest(held as NonNullable<typeof held>, { sentAt });
    expect(plain.ok && JSON.parse(plain.bodyText)).not.toHaveProperty(
      'collected_ip',
    );
  });

  it('adds collected_ip to the top-process and inventory requests too', () => {
    store.enqueueSnapshot({
      kind: 'top',
      sampleTime: T0,
      ip: '10.0.0.9',
      body: {
        sample_time: iso(T0),
        by_cpu: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
        by_memory: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    store.enqueueSnapshot({
      kind: 'inventory',
      sampleTime: T0,
      ip: '10.0.0.9',
      body: {
        captured_at: iso(T0),
        processes: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    const builder = new BatchBuilder(store);
    for (const stream of ['top', 'inventory'] as const) {
      const batch = builder.nextHeld(stream, IP);
      const built = buildRequest(batch as NonNullable<typeof batch>, {
        sentAt,
        reportedIp: IP,
        collectedIp: '10.0.0.9',
      });
      expect(built.ok, stream).toBe(true);
      if (!built.ok) continue;
      const body = JSON.parse(built.bodyText) as Record<string, unknown>;
      expect(body['reported_ip']).toBe(IP);
      expect(body['collected_ip']).toBe('10.0.0.9');
    }
  });

  it('next serves only the current IP and nextHeld only the other IPs, whichever side is asked', () => {
    store.appendSamples([fast(T0, IP), fast(T0 + 2000, '10.0.0.9')]);
    const builder = new BatchBuilder(store);
    expect(builder.nextHeld('metrics', IP)?.ip).toBe('10.0.0.9');
    const current = builder.next('metrics', IP);
    expect(current?.ip).toBe(IP);
    expect(current?.items).toHaveLength(1);
    // Asking from the other side swaps the roles, so the same rows are "held" only relative to the current IP.
    expect(builder.nextHeld('metrics', '10.0.0.9')?.ip).toBe(IP);
    store.acknowledgeBatch((current as NonNullable<typeof current>).batchId);
    expect(builder.nextHeld('metrics', '10.0.0.77')?.ip).toBeDefined();
  });

  it('regenerates sent_at on every attempt but keeps batch id and samples', () => {
    store.appendSamples([fast(T0)]);
    const batch = new BatchBuilder(store).next('metrics', IP);
    const a = buildRequest(batch as NonNullable<typeof batch>, { sentAt });
    const b = buildRequest(batch as NonNullable<typeof batch>, {
      sentAt: new Date(sentAt.getTime() + 60_000),
    });
    const parse = (r: typeof a) =>
      JSON.parse(r.ok ? r.bodyText : '{}') as Record<string, unknown>;
    expect(parse(a)['sent_at']).not.toBe(parse(b)['sent_at']);
    expect({ ...parse(a), sent_at: 0 }).toEqual({ ...parse(b), sent_at: 0 });
  });

  it('builds top and inventory requests the contract accepts', () => {
    store.enqueueSnapshot({
      kind: 'top',
      sampleTime: T0,
      ip: IP,
      body: {
        sample_time: iso(T0),
        by_cpu: [{ pid: 4, name: 'node', cpu_pct: 3.5, mem_bytes: 100 }],
        by_memory: [{ pid: 4, name: 'node', cpu_pct: 3.5, mem_bytes: 100 }],
      },
    });
    store.enqueueSnapshot({
      kind: 'inventory',
      sampleTime: T0,
      ip: IP,
      body: {
        captured_at: iso(T0),
        processes: [
          {
            pid: 4,
            name: 'node',
            cpu_pct: null,
            mem_bytes: 100,
            started_at: iso(T0 - 1000),
          },
        ],
      },
    });
    const builder = new BatchBuilder(store);
    const top = builder.next('top', IP);
    const inventory = builder.next('inventory', IP);
    const topBuilt = buildRequest(top as NonNullable<typeof top>, { sentAt });
    const invBuilt = buildRequest(inventory as NonNullable<typeof inventory>, {
      sentAt,
    });
    expect(topBuilt.ok && invBuilt.ok).toBe(true);
    if (!topBuilt.ok || !invBuilt.ok) return;
    expect(topBuilt.path).toBe(STREAM_PATHS.top);
    expect(invBuilt.path).toBe(STREAM_PATHS.inventory);
    expect(parseTopProcesses(JSON.parse(topBuilt.bodyText)).ok).toBe(true);
    expect(parseProcessInventory(JSON.parse(invBuilt.bodyText)).ok).toBe(true);
  });

  it('refuses an invalid stored sample with field paths and no values', () => {
    store.appendSamples([
      {
        kind: 'fast',
        sampleTime: T0,
        ip: IP,
        body: { sample_time: iso(T0), cpu_pct: 4242 },
      },
    ]);
    const batch = new BatchBuilder(store).next('metrics', IP);
    const built = buildRequest(batch as NonNullable<typeof batch>, { sentAt });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.reason).toBe('invalid');
    expect(built.errors.map((error) => error.path)).toContain(
      'fast[0].cpu_pct',
    );
    expect(JSON.stringify(built.errors)).not.toContain('4242');
  });

  it('refuses a batch over the body limit', () => {
    store.appendSamples([
      {
        kind: 'fast',
        sampleTime: T0,
        ip: IP,
        body: { sample_time: iso(T0), cpu_pct: 1, x: 'z'.repeat(1_100_000) },
      },
    ]);
    const batch = new BatchBuilder(store).next('metrics', IP);
    const built = buildRequest(batch as NonNullable<typeof batch>, { sentAt });
    expect(built.ok).toBe(false);
  });
});

describe('the queue sink', () => {
  const fastSample = {
    sample_time: iso(T0),
    cpu_pct: 10,
    mem_used_bytes: 5,
  } as never;

  it('queues each assembled kind with the collection-time IP and ignores host metadata', () => {
    const sink = createQueueSink(store, { getIp: () => IP });
    const assembled: Assembled[] = [
      { kind: 'fast', sample: fastSample },
      {
        kind: 'slow',
        sample: { sample_time: iso(T0), net_rx_bps: 1 } as never,
      },
      {
        kind: 'devices',
        samples: [
          {
            sample_time: iso(T0),
            kind: 'nic',
            device: 'eth0',
            rx_bps: 1,
            tx_bps: 2,
          } as never,
          {
            sample_time: iso(T0),
            kind: 'nic',
            device: 'eth1',
            rx_bps: 1,
            tx_bps: 2,
          } as never,
        ],
      },
      {
        kind: 'top',
        snapshot: { sample_time: iso(T0), by_cpu: [], by_memory: [] } as never,
      },
      { kind: 'inventory', capturedAt: new Date(T0), processes: [] },
      { kind: 'system', metadata: {} as never },
    ];
    expect(assembled.map((item) => sink(item))).toEqual([
      'queued',
      'queued',
      'queued',
      'queued',
      'queued',
      'ignored',
    ]);
    expect(store.stats().pendingSamples).toBe(4);
    const builder = new BatchBuilder(store);
    expect(builder.next('metrics', IP)?.items).toHaveLength(4);
    expect(builder.next('top', IP)?.items).toHaveLength(1);
    const inventory = builder.next('inventory', IP);
    expect(inventory?.items[0]?.body).toEqual({
      captured_at: '2026-12-04T10:00:00.002Z',
      processes: [],
    });
  });

  it('queues nothing while no IP is known', () => {
    let ip: string | null = null;
    const sink = createQueueSink(store, { getIp: () => ip });
    expect(sink({ kind: 'fast', sample: fastSample })).toBe('skipped_no_ip');
    expect(store.stats().pendingSamples).toBe(0);
    ip = IP;
    expect(sink({ kind: 'fast', sample: fastSample })).toBe('queued');
    expect(store.stats().pendingSamples).toBe(1);
  });
});
