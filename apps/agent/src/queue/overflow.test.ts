import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BatchBuilder, createQueueSink } from '../batching/index.js';
import type { LogLine } from '../delivery/helpers.js';
import { recordingLogger } from '../delivery/helpers.js';
import { createQueueGuard, openQueue } from './index.js';
import type { NewSample, QueueStore } from './index.js';

const IP = '10.0.0.11';
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const MAX_AGE_MS = 24 * HOUR;

let dir: string;
let store: QueueStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smd-overflow-'));
  store = openQueue({ dir });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A sample about 1 KiB in size. */
const big = (ms: number, ip = IP): NewSample => ({
  kind: 'fast',
  sampleTime: ms,
  ip,
  body: { sample_time: new Date(ms).toISOString(), pad: 'x'.repeat(1000) },
});
const batch = (count: number, start: number, step = 1000): NewSample[] =>
  Array.from({ length: count }, (_, index) => big(start + index * step));

const times = (): number[] => {
  const builder = new BatchBuilder(store);
  const all: number[] = [];
  for (;;) {
    const next = builder.next('metrics', IP);
    if (next === null) return all;
    all.push(...next.items.map((item) => item.sampleTime));
    store.acknowledgeBatch(next.batchId);
  }
};

describe('the age limit (AC1)', () => {
  it('drops samples older than the limit and keeps newer ones, recording the range', () => {
    store.appendSamples([
      ...batch(5, NOW - 30 * HOUR),
      ...batch(5, NOW - 23 * HOUR),
    ]);
    const dropped = store.enforceLimits({
      maxBytes: 1e9,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    expect(dropped).toEqual([
      {
        reason: 'age',
        samples: 5,
        bytes: expect.any(Number),
        firstSampleTime: NOW - 30 * HOUR,
        lastSampleTime: NOW - 30 * HOUR + 4000,
      },
    ]);
    expect(times()).toHaveLength(5);
    expect(store.gaps()).toMatchObject([
      {
        reason: 'age',
        droppedSamples: 5,
        firstSampleTime: NOW - 30 * HOUR,
        lastSampleTime: NOW - 30 * HOUR + 4000,
      },
    ]);
    expect(store.stats().droppedSamplesTotal).toBe(5);
  });

  it('drops an old batch that has not been sent, but never one in flight', () => {
    store.appendSamples(batch(3, NOW - 30 * HOUR));
    const builder = new BatchBuilder(store);
    const frozen = builder.next('metrics', IP);
    store.beginAttempt(frozen?.batchId ?? '');
    expect(
      store.enforceLimits({ maxBytes: 1e9, maxAgeMs: MAX_AGE_MS, now: NOW }),
    ).toEqual([]);
    expect(store.stats().batchCount).toBe(1);
    store.releaseBatch(frozen?.batchId ?? '');
    const dropped = store.enforceLimits({
      maxBytes: 1e9,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    expect(dropped[0]).toMatchObject({ reason: 'age', samples: 3 });
    expect(store.stats().batchCount).toBe(0);
  });

  it('follows a changed limit (the heartbeat can change it)', () => {
    store.appendSamples(batch(4, NOW - 3 * HOUR));
    expect(
      store.enforceLimits({ maxBytes: 1e9, maxAgeMs: MAX_AGE_MS, now: NOW }),
    ).toEqual([]);
    expect(
      store.enforceLimits({ maxBytes: 1e9, maxAgeMs: HOUR, now: NOW })[0],
    ).toMatchObject({ samples: 4 });
  });
});

describe('the size limit (AC1)', () => {
  it('drops the oldest samples first until the queue is at 90% of the limit', () => {
    store.appendSamples(batch(2000, NOW - HOUR));
    const limit = 1_000_000;
    expect(store.stats().sizeBytes).toBeGreaterThan(limit);
    const dropped = store.enforceLimits({
      maxBytes: limit,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.reason).toBe('size');
    expect(store.stats().sizeBytes).toBeLessThanOrEqual(limit);
    expect(store.stats().sizeBytes).toBeGreaterThan(limit * 0.5);
    const kept = times();
    // What remains is the newest contiguous tail; what was dropped is exactly the oldest head.
    const droppedCount = dropped[0]?.samples ?? 0;
    expect(kept.length + droppedCount).toBe(2000);
    expect(kept[0]).toBe(NOW - HOUR + droppedCount * 1000);
    expect(dropped[0]?.firstSampleTime).toBe(NOW - HOUR);
    expect(dropped[0]?.lastSampleTime).toBe(
      NOW - HOUR + (droppedCount - 1) * 1000,
    );
    expect(store.stats().droppedSamplesTotal).toBe(droppedCount);
  });

  it('does nothing while the queue is within its limits', () => {
    store.appendSamples(batch(10, NOW - HOUR));
    expect(
      store.enforceLimits({ maxBytes: 1e9, maxAgeMs: MAX_AGE_MS, now: NOW }),
    ).toEqual([]);
    expect(store.gaps()).toEqual([]);
    expect(
      store.enforceLimits({ maxBytes: 1e9, maxAgeMs: MAX_AGE_MS, now: NOW }),
    ).toEqual([]);
  });

  it('never drops a batch in flight, even when everything else has gone', () => {
    store.appendSamples(batch(500, NOW - 2 * HOUR));
    const builder = new BatchBuilder(store);
    const inFlight = builder.next('metrics', IP);
    store.beginAttempt(inFlight?.batchId ?? '');
    store.appendSamples(batch(500, NOW - HOUR));
    const dropped = store.enforceLimits({
      maxBytes: 50_000,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    expect(dropped[0]?.reason).toBe('size');
    expect(store.stats().pendingSamples).toBe(0);
    expect(store.stats().batchCount).toBe(1);
    store.releaseBatch(inFlight?.batchId ?? '');
    expect(builder.next('metrics', IP)?.batchId).toBe(inFlight?.batchId);
    expect(builder.next('metrics', IP)?.items).toHaveLength(500);
  });

  it('drops a frozen batch that is not in flight before newer pending samples: oldest first', () => {
    store.appendSamples(batch(500, NOW - 3 * HOUR));
    const builder = new BatchBuilder(store);
    const frozen = builder.next('metrics', IP); // ready: it failed to send, nothing is in flight
    store.appendSamples(batch(1500, NOW - HOUR));
    const dropped = store.enforceLimits({
      maxBytes: 1_200_000,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    expect(dropped[0]).toMatchObject({
      reason: 'size',
      firstSampleTime: NOW - 3 * HOUR,
    });
    expect(store.stats().batchCount).toBe(0);
    expect(frozen?.items).toHaveLength(500);
    // The newest samples are what is left.
    expect(times().at(-1)).toBe(NOW - HOUR + 1499 * 1000);
  });

  it('keeps the queue bounded through a long outage, however many ticks pass', () => {
    const limit = 400_000;
    let worst = 0;
    for (let tick = 0; tick < 200; tick += 1) {
      store.appendSamples(batch(20, NOW - HOUR + tick * 20_000, 1000));
      store.enforceLimits({ maxBytes: limit, maxAgeMs: MAX_AGE_MS, now: NOW });
      worst = Math.max(worst, store.stats().sizeBytes);
    }
    expect(worst).toBeLessThanOrEqual(limit * 1.15);
    expect(store.stats().sizeBytes).toBeLessThanOrEqual(limit);
    expect(store.stats().droppedSamplesTotal + times().length).toBe(4000);
  });
});

describe('counted gaps (AC2)', () => {
  it('extends one gap while drops keep coming and starts a new one after a quiet minute', () => {
    store.appendSamples(batch(2000, NOW - 5 * HOUR));
    const options = { maxBytes: 1_000_000, maxAgeMs: MAX_AGE_MS };
    store.enforceLimits({ ...options, now: NOW });
    store.appendSamples(batch(2000, NOW - 4 * HOUR));
    store.enforceLimits({ ...options, now: NOW + 5000 });
    expect(store.gaps()).toHaveLength(1);
    store.appendSamples(batch(2000, NOW - 3 * HOUR));
    store.enforceLimits({ ...options, now: NOW + 5 * 60_000 });
    const gaps = store.gaps();
    expect(gaps).toHaveLength(2);
    expect(gaps[0]?.droppedSamples).toBeGreaterThan(0);
    expect(gaps[0]?.firstSampleTime).toBe(NOW - 5 * HOUR);
    const total = gaps.reduce((sum, gap) => sum + (gap.droppedSamples ?? 0), 0);
    expect(total).toBe(store.stats().droppedSamplesTotal);
  });

  it('keeps the counters across a restart, ready for the heartbeat', () => {
    store.appendSamples(batch(2000, NOW - HOUR));
    store.enforceLimits({
      maxBytes: 1_000_000,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    const total = store.stats().droppedSamplesTotal;
    store.close();
    store = openQueue({ dir });
    expect(store.stats().droppedSamplesTotal).toBe(total);
    expect(store.gaps().length).toBeGreaterThan(0);
  });
});

describe('snapshots stay replace-latest (AC3)', () => {
  it('keeps only the newest unsent snapshot and ignores it when dropping samples', () => {
    for (const index of [1, 2, 3]) {
      store.enqueueSnapshot({
        kind: 'top',
        sampleTime: NOW - HOUR + index,
        ip: IP,
        body: {
          sample_time: new Date(NOW - HOUR + index).toISOString(),
          by_cpu: [],
          by_memory: [],
        },
      });
    }
    store.appendSamples(batch(2000, NOW - HOUR));
    store.enforceLimits({
      maxBytes: 1_000_000,
      maxAgeMs: MAX_AGE_MS,
      now: NOW,
    });
    const top = new BatchBuilder(store).next('top', IP);
    expect(top?.items.map((item) => item.sampleTime)).toEqual([NOW - HOUR + 3]);
  });
});

describe('the guard (the tick that enforces the limits)', () => {
  it('enforces the live limits and logs a rate-limited warning with the range and no content', () => {
    const { logger, lines } = recordingLogger();
    let clock = NOW;
    let maxBytes = 1_000_000;
    const guard = createQueueGuard({
      store,
      logger,
      now: () => clock,
      limits: () => ({ maxBytes, maxAgeHours: 24 }),
    });
    store.appendSamples(batch(2000, NOW - HOUR));
    expect(guard()[0]?.reason).toBe('size');
    const warnings = (): LogLine[] =>
      lines.filter((line) => line.level === 'warn');
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]?.fields).toMatchObject({
      reason: 'size',
      dropped_samples: expect.any(Number),
    });
    expect(JSON.stringify(warnings()[0])).not.toContain('xxxx');

    // More drops within the minute are folded into the next line, not logged at once.
    store.appendSamples(batch(2000, NOW - 30 * 60_000));
    clock += 5000;
    guard();
    expect(warnings()).toHaveLength(1);
    clock += 60_000;
    store.appendSamples(batch(2000, NOW - 20 * 60_000));
    guard();
    expect(warnings()).toHaveLength(2);

    // A smaller configured limit applies on the next tick.
    maxBytes = 200_000;
    guard();
    expect(store.stats().sizeBytes).toBeLessThanOrEqual(200_000);
  });
});

describe('when the queue cannot be written (disk full)', () => {
  it('counts the lost samples, logs once a minute and never throws into the collectors', () => {
    const { logger, lines } = recordingLogger();
    let clock = NOW;
    const failing = {
      appendSamples: () => {
        throw Object.assign(new Error('database or disk is full'), {
          errcode: 13,
        });
      },
      enqueueSnapshot: () => {
        throw Object.assign(new Error('database or disk is full'), {
          errcode: 13,
        });
      },
    } as unknown as QueueStore;
    const sink = createQueueSink(failing, {
      getIp: () => IP,
      logger,
      now: () => clock,
    });
    const fast = {
      kind: 'fast',
      sample: { sample_time: new Date(NOW).toISOString() },
    } as never;
    expect(sink(fast)).toBe('write_failed');
    expect(sink(fast)).toBe('write_failed');
    expect(
      sink({
        kind: 'devices',
        samples: [
          { sample_time: new Date(NOW).toISOString() },
          { sample_time: new Date(NOW).toISOString() },
        ],
      } as never),
    ).toBe('write_failed');
    expect(sink.stats().writeFailures).toBe(4);
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({ sqlite: 'sqlite_13' });
    clock += 61_000;
    sink(fast);
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(2);
  });
});
