import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IP, T0, createRig, fastSample, manySamples } from './helpers.js';
import type { Rig } from './helpers.js';

let rig: Rig;
beforeEach(() => {
  rig = createRig();
});
afterEach(() => rig.dispose());

const batchIds = (): string[] =>
  rig.api.requests.map((request) => String(request.body['batch_id']));

describe('sending in sequence order (AC4)', () => {
  it('sends batches in the order they were frozen, whatever the sample times say', async () => {
    // A clock that stepped back: the rows collected later carry earlier sample times.
    rig.store.appendSamples([
      ...manySamples(500, T0 + 600_000),
      ...manySamples(500, T0),
      ...manySamples(10, T0 + 300_000),
    ]);
    for (let step = 0; step < 3; step += 1)
      await rig.deliverer.deliverOnce('metrics');
    const firstTimes =
      rig.api.ledger.get(batchIds()[0] as string)?.sampleTimes ?? [];
    expect(firstTimes[0]).toBe(new Date(T0 + 600_000).toISOString());
    const order = rig.api.requests.map(
      (request) => (request.body['fast'] as unknown[]).length,
    );
    expect(order).toEqual([500, 500, 10]);
    expect(rig.api.stored).toHaveLength(1010);
  });

  it('keeps the order across failures: nothing overtakes a batch that is being retried', async () => {
    rig.store.appendSamples(manySamples(1200));
    rig.api.enqueue({ kind: 'drop' }, { kind: 'timeout' });
    const results: string[] = [];
    for (let step = 0; step < 6; step += 1) {
      const result = await rig.deliverer.deliverOnce('metrics');
      results.push(result.kind);
      if (result.kind === 'idle') break;
    }
    expect(results).toEqual([
      'retry',
      'retry',
      'acknowledged',
      'acknowledged',
      'acknowledged',
      'idle',
    ]);
    const ids = batchIds();
    expect(ids[0]).toBe(ids[1]);
    expect(ids[1]).toBe(ids[2]);
    expect(new Set(ids).size).toBe(3);
    const stored = rig.api.stored;
    expect(stored).toEqual([...stored].sort());
  });

  it('after a lost acknowledgement the replay of the old batch comes before the next one', async () => {
    rig.store.appendSamples(manySamples(600));
    rig.api.enqueue({ kind: 'accept_then_drop' });
    await rig.deliverer.deliverOnce('metrics');
    await rig.deliverer.deliverOnce('metrics');
    await rig.deliverer.deliverOnce('metrics');
    const ids = batchIds();
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(rig.api.stored).toHaveLength(600);
  });
});

describe('older batches arriving after newer ones (AC4)', () => {
  it('lets the server accept a replayed old batch after newer data, without duplicates', async () => {
    const oldIp = '10.0.0.9';
    rig.store.appendSamples([
      ...manySamples(5, T0, oldIp),
      ...manySamples(5, T0 + 600_000),
    ]);
    // The agent is associated with the new IP: the old batch is held while the new data goes out.
    rig.api.associatedIp = IP;
    await rig.deliverer.deliverOnce('metrics');
    expect(rig.api.stored).toHaveLength(5);
    expect(rig.api.stored[0]).toBe(new Date(T0 + 600_000).toISOString());
    // Later the agent is associated with the old IP again: the older samples arrive after the newer ones.
    rig.ip = oldIp;
    rig.api.associatedIp = oldIp;
    await rig.deliverer.deliverOnce('metrics');
    expect(rig.api.stored).toHaveLength(10);
    expect(rig.api.stored[5]).toBe(new Date(T0).toISOString());
    expect(rig.api.ledger.size).toBe(2);
  });

  it('keeps an old sample deliverable up to 30 days, and drops a batch the server will never accept', async () => {
    const day = 24 * 3_600_000;
    rig.store.appendSamples([fastSample(T0 + 3_600_000 - 29 * day)]);
    expect((await rig.deliverer.deliverOnce('metrics')).kind).toBe(
      'acknowledged',
    );
    rig.store.appendSamples([fastSample(T0 + 3_600_000 - 31 * day)]);
    expect(await rig.deliverer.deliverOnce('metrics')).toMatchObject({
      kind: 'rejected',
      reason: 'server',
    });
  });
});
