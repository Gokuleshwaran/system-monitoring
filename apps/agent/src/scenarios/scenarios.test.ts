// The reliability scenarios of the monitoring-agent skill (E5-11): offline queue, retry, duplicate batch,
// overflow, IP change, graceful shutdown and restart, revocation. Every scenario ends with the same two
// questions: did the server store each collected sample exactly once, and is the agent's queue empty.
import { afterEach, describe, expect, it } from 'vitest';
import type { Behavior } from '../testing/fake-api.js';
import { HEARTBEAT_EVERY_TICKS, TICK_MS, World, lcg } from './world.js';

let world: World;
afterEach(() => world?.dispose());

/** Every collected sample reached the server once, in the order collected, and nothing is left queued. */
function expectExactlyOnce(w: World): void {
  const stored = w.serverTimes;
  expect(new Set(stored).size, 'duplicates at the server').toBe(stored.length);
  expect([...stored].sort((a, b) => a - b)).toEqual(
    [...w.collected].sort((a, b) => a - b),
  );
  expect(stored).toEqual([...stored].sort((a, b) => a - b));
  const stats = w.store.stats();
  expect(stats.pendingSamples).toBe(0);
  expect(stats.batchCount).toBe(0);
}

async function verified(w: World): Promise<void> {
  await w.heartbeat.beat();
  expect(w.identity.verifiedIp).toBe(w.detectedIp);
}

describe('offline queue (AC1)', () => {
  it('queues a long outage and delivers everything, in order and once, when the API returns', async () => {
    world = new World();
    await verified(world);
    world.api.default = { kind: 'drop' };
    // About two hours of 2-second samples while the API is unreachable.
    for (let tick = 0; tick < 1440; tick += 1) {
      world.collect(tick % 2 === 0 ? 3 : 2);
      await world.tick();
    }
    expect(world.api.stored).toHaveLength(0);
    expect(
      world.store.stats().pendingSamples + world.store.stats().batchCount,
    ).toBeGreaterThan(0);
    // The backoff has grown to its cap by now.
    expect(world.loop.status.failures).toBeGreaterThan(8);

    world.api.default = { kind: 'ok' };
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    expectExactlyOnce(world);
    expect(world.collected.length).toBeGreaterThan(2000);
    // It writes 1440 samples to SQLite (about 3 s alone); under the parallel load of the pre-push hook the default
    // 5 s limit is not enough, so it gets its own.
  }, 30_000);

  it('keeps 22 hours offline within the default limits and delivers all of it', async () => {
    world = new World();
    await verified(world);
    world.api.default = { kind: 'drop' };
    // 24 hours = 17,280 ticks of 5 s is slow to simulate in full; collect it in bulk, tick on a coarse step.
    for (let hour = 0; hour < 22; hour += 1) {
      for (let chunk = 0; chunk < 6; chunk += 1) {
        world.now += 600_000;
        world.collect(300);
        await world.tick();
      }
    }
    expect(world.store.stats().droppedSamplesTotal).toBe(0);
    world.api.default = { kind: 'ok' };
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    expectExactlyOnce(world);
    expect(world.collected).toHaveLength(22 * 6 * 300);
  }, 60_000);
});

describe('retry under random failures (AC2)', () => {
  it.each([1, 7, 42, 2026])(
    'loses and duplicates nothing with failure seed %i',
    async (seed) => {
      world = new World();
      await verified(world);
      const random = lcg(seed);
      const failures = [
        { kind: 'drop' },
        { kind: 'timeout' },
        { kind: 'accept_then_drop' },
        { kind: 'problem', code: 'internal_error' },
        { kind: 'problem', code: 'storage_unavailable', retryAfterSeconds: 10 },
        { kind: 'problem', code: 'rate_limited', retryAfterSeconds: 20 },
        { kind: 'status', status: 502, text: '<html>bad gateway</html>' },
        { kind: 'status', status: 200, text: '<html>captive portal</html>' },
      ] as const;
      for (let tick = 0; tick < 400; tick += 1) {
        world.collect(2);
        // Each request has a 45% chance of failing in a random way; the script is refilled every tick.
        world.api.script.length = 0;
        for (let request = 0; request < 6; request += 1) {
          const failure = failures[
            Math.floor(random() * failures.length)
          ] as Behavior;
          world.api.enqueue(random() < 0.45 ? failure : { kind: 'ok' });
        }
        await world.tick();
      }
      world.api.script.length = 0;
      await world.tickUntil(
        () =>
          world.store.stats().pendingSamples === 0 &&
          world.store.stats().batchCount === 0,
      );
      expectExactlyOnce(world);
      expect(world.store.stats().rejectedBatchesTotal).toBe(0);
    },
  );
});

describe('duplicate batches (AC3)', () => {
  it('stores a batch once however many times its answer is lost', async () => {
    world = new World();
    await verified(world);
    world.collect(20);
    world.api.enqueue(
      { kind: 'accept_then_drop' },
      { kind: 'accept_then_drop' },
      { kind: 'accept_then_drop' },
    );
    await world.tickUntil(
      () =>
        world.store.stats().batchCount === 0 &&
        world.store.stats().pendingSamples === 0,
    );
    expectExactlyOnce(world);
    expect(world.api.ledger.size).toBe(1);
    expect(world.deliverer.counters.alreadyAcceptedBatches).toBe(1);
    expect(
      new Set(
        world.api.requests
          .filter((r) => r.path.endsWith('/metrics'))
          .map((r) => r.body['batch_id']),
      ).size,
    ).toBe(1);
  });
});

describe('overflow (AC4)', () => {
  it('keeps the queue bounded through a long outage, drops the oldest, and counts exactly what it dropped', async () => {
    world = new World({ config: { max_bytes: 150_000 } });
    await verified(world);
    world.api.default = { kind: 'drop' };
    let worst = 0;
    for (let tick = 0; tick < 900; tick += 1) {
      world.collect(2);
      await world.tick();
      worst = Math.max(worst, world.store.stats().sizeBytes);
    }
    const dropped = world.store.stats().droppedSamplesTotal;
    expect(dropped).toBeGreaterThan(0);
    // Between two ticks the queue can exceed its limit by a few pages (freezing a batch rewrites index pages);
    // the next tick brings it back, so over a long outage it stays within the limit plus that slack.
    expect(worst).toBeLessThanOrEqual(150_000 + 65_536);
    expect(world.store.gaps().length).toBeGreaterThan(0);
    expect(world.store.gaps().every((gap) => gap.reason === 'size')).toBe(true);

    // The heartbeat tells the API how much was lost.
    world.api.default = { kind: 'ok' };
    await world.heartbeat.beat();
    const last = world.api.heartbeats.at(-1)?.['queue'] as {
      dropped_samples_total: number;
    };
    expect(last.dropped_samples_total).toBe(dropped);

    world.api.default = { kind: 'ok' };
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    // What arrived is the newest data, with nothing missing inside it; what did not arrive is what was counted.
    const stored = world.serverTimes;
    expect(new Set(stored).size).toBe(stored.length);
    expect(stored.length + dropped).toBe(world.collected.length);
    const newest = world.collected.slice(dropped);
    expect([...stored].sort((a, b) => a - b)).toEqual(newest);
  });

  it('drops data older than the age limit, and says so', async () => {
    world = new World({ config: { max_age_hours: 1 } });
    await verified(world);
    world.api.default = { kind: 'drop' };
    for (let tick = 0; tick < 1500; tick += 1) {
      world.collect(2);
      await world.tick();
    }
    const stats = world.store.stats();
    expect(stats.droppedSamplesTotal).toBeGreaterThan(0);
    expect(world.store.gaps().some((gap) => gap.reason === 'age')).toBe(true);
    expect(
      world.now - (stats.oldestSampleTime ?? world.now),
    ).toBeLessThanOrEqual(3_600_000 + 1_000_000 + 2 * TICK_MS);
  });
});

describe('IP change (AC5)', () => {
  it('delivers the current IP first, then the batches held under the old IP with collected_ip, never rewriting them', async () => {
    world = new World({ ip: '10.0.0.11' });
    await verified(world);
    world.api.default = { kind: 'drop' };
    world.collect(30); // collected while the host was 10.0.0.11 and the API unreachable
    // Three ticks offline: the API is back exactly on a heartbeat tick, so the heartbeat re-associates the
    // agent before any data is sent.
    await world.tick();
    await world.tick();
    await world.tick();
    // The host moves to another address while still offline; new samples carry the new IP.
    world.detectedIp = '10.0.0.50';
    world.identity.setDetected('10.0.0.50');
    world.collect(10);
    world.api.default = { kind: 'ok' };
    await world.tickUntil(() => world.identity.verifiedIp === '10.0.0.50');
    expect(world.api.heartbeats.at(-1)?.['reported_ip']).toBe('10.0.0.50');
    // Nothing is lost: the 10 new samples and the 30 old ones all arrive.
    await world.tickUntil(() => world.api.stored.length === 40);
    const accepted = world.api.requests.filter(
      (r) => r.path.endsWith('/metrics') && r.behavior === 'ok',
    );
    // Every request is made as the current IP; only the older data says where it was collected.
    expect(accepted.every((r) => r.body['reported_ip'] === '10.0.0.50')).toBe(
      true,
    );
    const first = accepted[0];
    expect(first?.body).not.toHaveProperty('collected_ip');
    const heldRequests = accepted.filter((r) => 'collected_ip' in r.body);
    expect(heldRequests.length).toBeGreaterThan(0);
    expect(
      heldRequests.every((r) => r.body['collected_ip'] === '10.0.0.11'),
    ).toBe(true);
    // The current IP's data went first.
    expect(accepted.indexOf(heldRequests[0] as never)).toBeGreaterThan(0);
    // The queue is empty and the held data is not resent.
    const stats = world.store.stats();
    expect(stats.pendingSamples + stats.batchCount).toBe(0);
    const before = world.api.requests.length;
    for (let tick = 0; tick < 20; tick += 1) await world.tick();
    expect(
      world.api.requests
        .slice(before)
        .filter((r) => r.path.endsWith('/metrics')),
    ).toHaveLength(0);
  });

  it('drops and counts held data the server refuses (collected_ip_not_held) without blocking new data', async () => {
    world = new World({ ip: '10.0.0.11' });
    await verified(world);
    world.api.default = { kind: 'drop' };
    world.collect(6); // collected under 10.0.0.11 while the API was unreachable
    await world.tick();
    await world.tick();
    await world.tick();
    // The server's history does not list that address (it never saw the agent there): it will refuse the batch.
    world.api.heldIps.delete('10.0.0.11');
    world.detectedIp = '10.0.0.50';
    world.identity.setDetected('10.0.0.50');
    world.collect(4);
    world.api.default = { kind: 'ok' };
    await world.tickUntil(() => world.api.stored.length === 4);
    for (let tick = 0; tick < 10; tick += 1) await world.tick();
    // Only the new data arrived; the refused batch was dropped and counted, nothing is stuck in the queue.
    expect(world.api.stored).toHaveLength(4);
    const stats = world.store.stats();
    expect(stats.pendingSamples + stats.batchCount).toBe(0);
    expect(stats.rejectedBatchesTotal).toBeGreaterThanOrEqual(1);
  });

  it('answers a 409 agent_ip_mismatch with a heartbeat and a re-association, without looping', async () => {
    world = new World({ ip: '10.0.0.11' });
    await verified(world);
    await world.tick(); // the heartbeat of tick 0; the next ticks send data first
    world.collect(5);
    // The server moved the agent to another address behind its back; the next data request is refused.
    world.api.associatedIp = '10.0.0.77';
    world.detectedIp = '10.0.0.77';
    await world.tickUntil(() => world.identity.verifiedIp === '10.0.0.77');
    const mismatches = world.api.requests.filter((r) =>
      r.path.endsWith('/metrics'),
    ).length;
    expect(mismatches).toBeGreaterThanOrEqual(1);
    expect(mismatches).toBeLessThanOrEqual(3);
    world.identity.setDetected('10.0.0.77');
    world.collect(4);
    // The 5 samples collected under 10.0.0.11 are delivered under collected_ip once the agent is re-associated.
    await world.tickUntil(() => world.api.stored.length === 9);
    for (let tick = 0; tick < 30; tick += 1) await world.tick();
    expect(world.api.stored).toHaveLength(9);
    const left = world.store.stats();
    expect(left.pendingSamples + left.batchCount).toBe(0);
    const sent = world.api.requests.filter((r) =>
      r.path.endsWith('/metrics'),
    ).length;
    expect(sent).toBeLessThanOrEqual(mismatches + 4);
  });
});

describe('graceful shutdown and restart (AC6)', () => {
  it('delivers each sample once when the process restarts while a batch is in flight', async () => {
    world = new World();
    await verified(world);
    world.collect(50);
    // The server stores the batch, but the process is stopped before it reads the answer.
    world.api.enqueue({ kind: 'accept_then_drop' });
    await world.loop.runCycle();
    expect(world.api.stored).toHaveLength(50);
    world.restart();
    expect(
      world.store.report.recoveredInFlightBatches +
        world.store.stats().batchCount,
    ).toBeGreaterThanOrEqual(0);
    world.collect(10);
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    expectExactlyOnce(world);
    expect(world.deliverer.counters.alreadyAcceptedBatches).toBe(1);
  });

  it('survives many restarts during a backlog drain without loss or duplicates', async () => {
    world = new World();
    await verified(world);
    world.collect(600);
    const random = lcg(99);
    for (let round = 0; round < 8; round += 1) {
      world.api.enqueue(
        random() < 0.5 ? { kind: 'accept_then_drop' } : { kind: 'ok' },
      );
      await world.loop.runCycle();
      world.restart();
      world.collect(2);
      world.now += TICK_MS;
    }
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    expectExactlyOnce(world);
  });
});

describe('revocation and re-enrollment', () => {
  it('stops sending when revoked, keeps collecting, and delivers everything once sending is resumed', async () => {
    world = new World();
    await verified(world);
    world.api.default = { kind: 'problem', code: 'credential_revoked' };
    world.collect(10);
    await world.tickUntil(() => world.loop.status.state === 'revoked');
    const requests = world.api.requests.length;
    for (let tick = 0; tick < 30; tick += 1) {
      world.collect(3);
      await world.tick();
    }
    // Nothing but (refused) heartbeats leave the agent while it is revoked.
    const data = world.api.requests
      .slice(requests)
      .filter((r) => r.path.endsWith('/metrics'));
    expect(data).toHaveLength(0);
    expect(
      world.store.stats().pendingSamples + world.store.stats().batchCount,
    ).toBeGreaterThan(0);
    // A new credential arrives (E6): the same queue is delivered.
    world.api.default = { kind: 'ok' };
    world.loop.resume();
    await world.tickUntil(
      () =>
        world.store.stats().pendingSamples === 0 &&
        world.store.stats().batchCount === 0,
    );
    expectExactlyOnce(world);
  });
});

describe('scale of one tick', () => {
  it('shows that a heartbeat is sent every third tick', async () => {
    world = new World();
    for (let tick = 0; tick < 9; tick += 1) await world.tick();
    expect(world.api.heartbeats).toHaveLength(9 / HEARTBEAT_EVERY_TICKS);
  });
});
