import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Backoff } from './backoff.js';
import { DeliveryLoop } from './delivery-loop.js';
import type { DeliveryLoopDeps } from './delivery-loop.js';
import {
  T0,
  createRig,
  fastSample,
  manySamples,
  recordingLogger,
} from './helpers.js';
import type { Rig } from './helpers.js';

let rig: Rig;
let clock: number;
let sleeps: number[];
let mismatchCalls: number;

function loop(overrides: Partial<DeliveryLoopDeps> = {}): DeliveryLoop {
  return new DeliveryLoop({
    deliverer: rig.deliverer,
    backoff: new Backoff({ random: () => 0.999999 }),
    logger: recordingLogger().logger,
    batchIntervalMs: () => 5000,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onIpMismatch: async () => {
      mismatchCalls += 1;
    },
    ...overrides,
  });
}

beforeEach(() => {
  rig = createRig();
  clock = 1_000_000;
  sleeps = [];
  mismatchCalls = 0;
});
afterEach(() => rig.dispose());

describe('backoff after a failure (AC1)', () => {
  it('waits, then retries the same batch, and resets after a success', async () => {
    rig.store.appendSamples(manySamples(5));
    rig.api.enqueue({ kind: 'drop' }, { kind: 'drop' });
    const l = loop();

    const first = await l.runCycle();
    expect(first).toMatchObject({
      kind: 'backoff',
      reason: 'network',
      delayMs: 1000,
    });
    expect(rig.api.requests).toHaveLength(1);

    // Before the delay is over nothing is sent.
    clock += 999;
    expect(await l.runCycle()).toMatchObject({ kind: 'waiting', delayMs: 1 });
    expect(rig.api.requests).toHaveLength(1);

    clock += 1;
    expect(await l.runCycle()).toMatchObject({
      kind: 'backoff',
      delayMs: 2000,
    });
    clock += 2000;
    expect(await l.runCycle()).toMatchObject({ kind: 'idle', sent: 1 });
    expect(l.status.failures).toBe(0);
    expect(rig.api.requests.map((request) => request.body['batch_id'])).toEqual(
      Array(3).fill(rig.api.requests[0]?.body['batch_id']),
    );

    // The next outage starts at the base delay again.
    rig.store.appendSamples(manySamples(1, 9_000_000_000_000));
    rig.api.enqueue({ kind: 'drop' });
    expect(await l.runCycle()).toMatchObject({
      kind: 'backoff',
      delayMs: 1000,
    });
  });

  it('honors Retry-After over the backoff', async () => {
    rig.store.appendSamples(manySamples(2));
    rig.api.enqueue({
      kind: 'problem',
      code: 'rate_limited',
      retryAfterSeconds: 90,
    });
    const l = loop();
    expect(await l.runCycle()).toMatchObject({
      kind: 'backoff',
      reason: 'rate_limited',
      delayMs: 90_000,
    });
    clock += 89_999;
    expect((await l.runCycle()).kind).toBe('waiting');
    clock += 1;
    expect((await l.runCycle()).kind).toBe('idle');
  });

  it('caps the wait at five minutes however long the outage lasts', async () => {
    rig.store.appendSamples(manySamples(2));
    rig.api.default = { kind: 'drop' };
    const l = loop();
    let last = 0;
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const result = await l.runCycle();
      if (result.kind === 'backoff') {
        last = result.delayMs;
        clock += result.delayMs;
      }
    }
    expect(last).toBe(300_000);
    expect(rig.store.stats().batchCount).toBe(1);
  });
});

describe('non-retryable answers (AC1)', () => {
  it('does not retry or back off after a recognized rejection, and carries on', async () => {
    rig.store.appendSamples([
      ...manySamples(500),
      ...manySamples(2, 9_000_000_000_000),
    ]);
    rig.api.enqueue({ kind: 'problem', code: 'validation_failed' });
    const l = loop();
    expect(await l.runCycle()).toMatchObject({ kind: 'idle', sent: 2 });
    expect(l.status.failures).toBe(0);
    expect(rig.api.requests).toHaveLength(2);
  });
});

describe('a revoked credential (AC2)', () => {
  it('stops sending, keeps the data, and starts again after resume', async () => {
    rig.store.appendSamples(manySamples(3));
    rig.api.enqueue({ kind: 'problem', code: 'credential_revoked' });
    const l = loop();
    expect(await l.runCycle()).toEqual({ kind: 'revoked' });
    expect(l.status.state).toBe('revoked');
    for (let cycle = 0; cycle < 5; cycle += 1) {
      clock += 600_000;
      expect(await l.runCycle()).toEqual({ kind: 'revoked' });
    }
    expect(rig.api.requests).toHaveLength(1);
    expect(rig.store.stats().batchCount).toBe(1);
    l.resume();
    expect((await l.runCycle()).kind).toBe('idle');
    expect(rig.store.stats().batchCount).toBe(0);
  });

  it('keeps probing slowly while paused (invalid credential or claimed IP) and recovers by itself', async () => {
    rig.store.appendSamples(manySamples(3));
    rig.api.enqueue(
      { kind: 'problem', code: 'ip_already_claimed' },
      { kind: 'problem', code: 'ip_already_claimed' },
    );
    const l = loop();
    expect(await l.runCycle()).toMatchObject({
      kind: 'paused',
      reason: 'ip_already_claimed',
      delayMs: 1000,
    });
    expect(l.status.state).toBe('paused');
    clock += 1000;
    expect(await l.runCycle()).toMatchObject({ kind: 'paused', delayMs: 2000 });
    clock += 2000;
    expect((await l.runCycle()).kind).toBe('idle');
    expect(l.status.state).toBe('running');
  });
});

describe('IP mismatch (decision C)', () => {
  it('asks for a heartbeat once, then retries at once; a repeated mismatch backs off', async () => {
    rig.store.appendSamples(manySamples(3));
    rig.api.enqueue(
      { kind: 'problem', code: 'agent_ip_mismatch' },
      { kind: 'problem', code: 'agent_ip_mismatch' },
      { kind: 'problem', code: 'agent_ip_mismatch' },
    );
    const l = loop();
    expect(await l.runCycle()).toMatchObject({
      kind: 'backoff',
      reason: 'ip_mismatch',
      delayMs: 0,
    });
    expect(mismatchCalls).toBe(1);
    expect(await l.runCycle()).toMatchObject({
      reason: 'ip_mismatch',
      delayMs: 1000,
    });
    expect(mismatchCalls).toBe(2);
    clock += 1000;
    expect((await l.runCycle()).kind).toMatchObject({} as never);
    expect(mismatchCalls).toBe(3);
  });
});

describe('a recovering agent does not flood the API (AC3)', () => {
  it('sends one request at a time with a gap between requests and a budget per cycle', async () => {
    // Dense times keep every sample inside the server's 5-minute window.
    rig.store.appendSamples(
      Array.from({ length: 500 * 30 }, (_, index) => fastSample(T0 + index)),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const original = rig.api.post.bind(rig.api);
    rig.api.post = (async (...args: Parameters<typeof original>) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      try {
        return await original(...args);
      } finally {
        inFlight -= 1;
      }
    }) as typeof rig.api.post;
    const l = loop({ maxBatchesPerCycle: 8 });
    const first = await l.runCycle();
    expect(first).toMatchObject({ kind: 'more', sent: 8 });
    expect(maxInFlight).toBe(1);
    expect(sleeps).toEqual(Array(8).fill(250));
    // The rest drains over the following cycles, never more than the budget at a time.
    let cycles = 1;
    while ((await l.runCycle()).kind === 'more') cycles += 1;
    expect(cycles).toBeGreaterThanOrEqual(3);
    expect(rig.api.stored).toHaveLength(15_000);
    expect(maxInFlight).toBe(1);
  });

  it('serves every stream each cycle even with a large metrics backlog', async () => {
    rig.store.appendSamples(manySamples(500 * 10));
    rig.store.enqueueSnapshot({
      kind: 'top',
      sampleTime: 1,
      ip: rig.ip as string,
      body: {
        sample_time: new Date(1_800_000_000_000).toISOString(),
        by_cpu: [],
        by_memory: [],
      },
    });
    const l = loop({ maxBatchesPerCycle: 2 });
    await l.runCycle();
    expect(
      rig.api.requests.map((request) => request.path.split('/').pop()),
    ).toEqual(['metrics', 'metrics', 'top']);
  });
});

describe('the timer', () => {
  it('ticks, runs maintenance every tick even while backing off, and stops cleanly', async () => {
    let maintenance = 0;
    rig.store.appendSamples(manySamples(2));
    rig.api.default = { kind: 'drop' };
    const l = loop({
      batchIntervalMs: () => 5,
      maintenance: () => {
        maintenance += 1;
      },
    });
    clock = 0;
    l.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await l.stop();
    expect(maintenance).toBeGreaterThanOrEqual(3);
    const requests = rig.api.requests.length;
    expect(requests).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.api.requests).toHaveLength(requests);
    expect(l.status.state).toBe('stopped');
    expect(await l.runCycle()).toEqual({ kind: 'stopped' });
  });
});
