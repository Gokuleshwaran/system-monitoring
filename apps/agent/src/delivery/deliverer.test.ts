import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IP, T0, createRig, fastSample, iso, manySamples } from './helpers.js';
import type { Rig } from './helpers.js';
import type { StepResult } from './deliverer.js';

let rig: Rig;
beforeEach(() => {
  rig = createRig();
});
afterEach(() => rig.dispose());

/** Delivers a stream until it is idle, a retry or a stop. */
async function run(
  stream: 'metrics' | 'top' | 'inventory' = 'metrics',
): Promise<StepResult[]> {
  const steps: StepResult[] = [];
  for (let guard = 0; guard < 200; guard += 1) {
    const step = await rig.deliverer.deliverOnce(stream);
    steps.push(step);
    if (['idle', 'no_ip', 'retry', 'paused', 'revoked'].includes(step.kind))
      break;
  }
  return steps;
}

describe('oldest first, deleted only on acknowledgement (AC1)', () => {
  it('sends batches oldest first and empties the queue once all are acknowledged', async () => {
    rig.store.appendSamples(manySamples(1203));
    const steps = await run();
    expect(steps.filter((step) => step.kind === 'acknowledged')).toHaveLength(
      3,
    );
    expect(steps.at(-1)?.kind).toBe('idle');
    expect(rig.api.stored).toHaveLength(1203);
    expect(rig.api.stored).toEqual([...rig.api.stored].sort());
    expect(rig.store.stats()).toMatchObject({
      pendingSamples: 0,
      batchCount: 0,
    });
    expect(rig.deliverer.counters).toMatchObject({
      acknowledgedBatches: 3,
      acknowledgedItems: 1203,
    });
  });

  it('keeps the batch in the queue while the request is in flight', async () => {
    rig.store.appendSamples(manySamples(3));
    let during = -1;
    const original = rig.api.post.bind(rig.api);
    rig.api.post = (async (...args: Parameters<typeof original>) => {
      during = rig.store.stats().batchCount;
      return original(...args);
    }) as typeof rig.api.post;
    await rig.deliverer.deliverOnce('metrics');
    expect(during).toBe(1);
    expect(rig.store.stats().batchCount).toBe(0);
  });

  it('does not touch the queue when nothing is pending', async () => {
    expect(await rig.deliverer.deliverOnce('metrics')).toEqual({
      kind: 'idle',
    });
    expect(rig.api.requests).toHaveLength(0);
  });
});

describe('idempotent replay (AC2)', () => {
  it('resends the same batch id after a lost response and the API answers already_accepted', async () => {
    rig.store.appendSamples(manySamples(10));
    rig.api.enqueue({ kind: 'accept_then_drop' });
    const first = await rig.deliverer.deliverOnce('metrics');
    expect(first).toMatchObject({ kind: 'retry' });
    expect(rig.store.stats().batchCount).toBe(1);
    const second = await rig.deliverer.deliverOnce('metrics');
    expect(second).toMatchObject({
      kind: 'acknowledged',
      alreadyAccepted: true,
      items: 10,
    });
    expect(rig.api.requests[0]?.body['batch_id']).toBe(
      rig.api.requests[1]?.body['batch_id'],
    );
    expect(rig.api.requests[0]?.body['fast']).toEqual(
      rig.api.requests[1]?.body['fast'],
    );
    // The server stored the samples exactly once.
    expect(rig.api.stored).toHaveLength(10);
    expect(rig.api.ledger.size).toBe(1);
    expect(rig.store.stats().batchCount).toBe(0);
    expect(rig.deliverer.counters.alreadyAcceptedBatches).toBe(1);
  });

  it('resends after a crash while in flight (a restart), with the original batch id', async () => {
    rig.store.appendSamples(manySamples(10));
    const batch = rig.builder.next('metrics', IP);
    rig.store.beginAttempt(batch?.batchId ?? '');
    const reopened = rig.restart();
    expect(reopened.report.recoveredInFlightBatches).toBe(1);
    const step = await rig.deliverer.deliverOnce('metrics');
    expect(step).toMatchObject({
      kind: 'acknowledged',
      batchId: batch?.batchId,
    });
    expect(rig.api.requests[0]?.body['batch_id']).toBe(batch?.batchId);
  });

  it('keeps sample times exactly as collected through any number of retries', async () => {
    rig.store.appendSamples([fastSample(T0), fastSample(T0 + 2000)]);
    rig.api.enqueue({ kind: 'drop' }, { kind: 'timeout' }, { kind: 'drop' });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await rig.deliverer.deliverOnce('metrics')).kind).toBe('retry');
    }
    await rig.deliverer.deliverOnce('metrics');
    expect(rig.api.stored).toEqual([iso(T0), iso(T0 + 2000)]);
    for (const request of rig.api.requests) {
      expect(
        (request.body['fast'] as Array<{ sample_time: string }>).map(
          (s) => s.sample_time,
        ),
      ).toEqual([iso(T0), iso(T0 + 2000)]);
    }
  });

  it('sends the same batch again when the acknowledgement names another batch', async () => {
    rig.store.appendSamples(manySamples(2));
    rig.api.enqueue({
      kind: 'status',
      status: 200,
      text: JSON.stringify({
        batch_id: '00000000-0000-4000-8000-000000000000',
        already_accepted: false,
        accepted: { fast: 2, slow: 0, devices: 0 },
        duplicate_samples: 0,
        server_time: iso(T0),
      }),
    });
    const step = await rig.deliverer.deliverOnce('metrics');
    expect(step).toMatchObject({
      kind: 'retry',
      outcome: { reason: 'bad_response' },
    });
    expect(rig.store.stats().batchCount).toBe(1);
  });
});

describe('failures keep the data (AC3)', () => {
  it.each([
    ['network drop', { kind: 'drop' } as const],
    ['timeout', { kind: 'timeout' } as const],
    [
      '503',
      {
        kind: 'problem',
        code: 'storage_unavailable',
        retryAfterSeconds: 5,
      } as const,
    ],
    ['500', { kind: 'problem', code: 'internal_error' } as const],
    [
      '429',
      { kind: 'problem', code: 'rate_limited', retryAfterSeconds: 20 } as const,
    ],
    [
      'a proxy error page',
      {
        kind: 'status',
        status: 502,
        text: '<html>bad gateway</html>',
      } as const,
    ],
    [
      'a captive portal',
      { kind: 'status', status: 200, text: '<html>login</html>' } as const,
    ],
    [
      'an unknown 400 page',
      { kind: 'status', status: 400, text: '<html>nope</html>' } as const,
    ],
  ])('retains the batch after %s', async (_name, behavior) => {
    rig.store.appendSamples(manySamples(4));
    rig.api.enqueue(behavior);
    const step = await rig.deliverer.deliverOnce('metrics');
    expect(step.kind).toBe('retry');
    expect(rig.store.stats().batchCount).toBe(1);
    expect(rig.api.ledger.size).toBe(0);
    expect(rig.deliverer.counters.rejectedBatches).toBe(0);
  });

  it('carries Retry-After to the caller', async () => {
    rig.store.appendSamples(manySamples(1));
    rig.api.enqueue({
      kind: 'problem',
      code: 'rate_limited',
      retryAfterSeconds: 20,
    });
    expect(await rig.deliverer.deliverOnce('metrics')).toMatchObject({
      kind: 'retry',
      outcome: { reason: 'rate_limited', retryAfterMs: 20_000 },
    });
  });

  it('retains the batch on a mismatching IP claim so the heartbeat can re-associate', async () => {
    rig.store.appendSamples(manySamples(2));
    rig.api.enqueue({ kind: 'problem', code: 'agent_ip_mismatch' });
    expect(await rig.deliverer.deliverOnce('metrics')).toMatchObject({
      kind: 'retry',
      outcome: { reason: 'ip_mismatch' },
    });
    expect(rig.store.stats().batchCount).toBe(1);
  });
});

describe('batches that can never be accepted are dropped and counted (AC4)', () => {
  it('drops a batch the API rejects with a recognized 400, logs ids and no payload, and goes on', async () => {
    rig.store.appendSamples([
      ...manySamples(500),
      ...manySamples(3, T0 + 2_000_000),
    ]);
    rig.api.enqueue({ kind: 'problem', code: 'validation_failed' });
    const steps = await run();
    expect(steps[0]).toMatchObject({ kind: 'rejected', reason: 'server' });
    expect(steps[1]).toMatchObject({ kind: 'acknowledged', items: 3 });
    expect(rig.store.stats().rejectedBatchesTotal).toBe(1);
    expect(rig.deliverer.counters.rejectedBatches).toBe(1);
    const line = rig.log.find((entry) =>
      entry.message.includes('rejected a batch'),
    );
    expect(line?.fields).toMatchObject({
      code: 'validation_failed',
      status: 400,
    });
    expect(JSON.stringify(line)).not.toContain('cpu_pct');
  });

  it('drops a stored batch that fails the contract before any request is made', async () => {
    rig.store.appendSamples([
      {
        kind: 'fast',
        sampleTime: T0,
        ip: IP,
        body: { sample_time: iso(T0), cpu_pct: 4242 },
      },
    ]);
    expect(await rig.deliverer.deliverOnce('metrics')).toMatchObject({
      kind: 'rejected',
      reason: 'invalid',
    });
    expect(rig.api.requests).toHaveLength(0);
    expect(rig.store.stats()).toMatchObject({
      batchCount: 0,
      rejectedBatchesTotal: 1,
    });
    const line = rig.log.find((entry) => entry.message.includes('invalid'));
    expect(JSON.stringify(line)).toContain('fast[0].cpu_pct');
    expect(JSON.stringify(line)).not.toContain('4242');
  });

  it('keeps the rejected count across a restart', async () => {
    rig.store.appendSamples(manySamples(1));
    rig.api.enqueue({ kind: 'problem', code: 'payload_too_large' });
    await rig.deliverer.deliverOnce('metrics');
    expect(rig.restart().stats().rejectedBatchesTotal).toBe(1);
  });
});

describe('credentials and identity (AC5)', () => {
  it('stops and keeps the data when the credential is revoked', async () => {
    rig.store.appendSamples(manySamples(3));
    rig.api.enqueue({ kind: 'problem', code: 'credential_revoked' });
    expect(await rig.deliverer.deliverOnce('metrics')).toEqual({
      kind: 'revoked',
    });
    expect(rig.store.stats().batchCount).toBe(1);
  });

  it.each(['credential_invalid', 'ip_already_claimed'] as const)(
    'pauses on %s and keeps the data',
    async (code) => {
      rig.store.appendSamples(manySamples(3));
      rig.api.enqueue({ kind: 'problem', code });
      expect(await rig.deliverer.deliverOnce('metrics')).toEqual({
        kind: 'paused',
        reason: code,
      });
      expect(rig.store.stats().batchCount).toBe(1);
    },
  );

  it('sends nothing before the agent has a verified IP', async () => {
    rig.ip = null;
    rig.store.appendSamples(manySamples(3));
    expect(await rig.deliverer.deliverOnce('metrics')).toEqual({
      kind: 'no_ip',
    });
    expect(rig.api.requests).toHaveLength(0);
  });
});

describe('held batches of an older IP (collected_ip, E7-15)', () => {
  const OLD = '10.0.0.9';
  const sentMetrics = () =>
    rig.api.requests.filter((request) => request.path.endsWith('/metrics'));

  it('sends the current IP first, then the held batch with reported_ip = the current IP and collected_ip = its own', async () => {
    rig.api.heldIps.add(OLD);
    // The older IP's samples are queued first, so only the delivery rule (not queue order) puts the current IP first.
    rig.store.appendSamples([
      ...manySamples(2, T0, OLD),
      ...manySamples(2, T0 + 60_000),
    ]);
    const steps = await run();
    expect(steps.filter((step) => step.kind === 'acknowledged')).toHaveLength(
      2,
    );
    const [first, second] = sentMetrics();
    expect(first?.body['reported_ip']).toBe(IP);
    expect(first?.body).not.toHaveProperty('collected_ip');
    expect(second?.body['reported_ip']).toBe(IP);
    expect(second?.body['collected_ip']).toBe(OLD);
    expect(rig.api.stored).toHaveLength(4);
    expect(rig.store.stats()).toMatchObject({
      pendingSamples: 0,
      batchCount: 0,
    });
  });

  it('never rewrites the IP of a held batch: its samples are sent exactly as collected', async () => {
    rig.api.heldIps.add(OLD);
    rig.store.appendSamples(manySamples(3, T0, OLD));
    await run();
    const sent = sentMetrics()[0]?.body as {
      fast: Array<{ sample_time: string }>;
    };
    expect(sent.fast.map((sample) => sample.sample_time)).toEqual([
      iso(T0),
      iso(T0 + 2000),
      iso(T0 + 4000),
    ]);
    expect(sent['collected_ip' as never]).toBe(OLD);
  });

  it('sends several older IPs oldest first, one batch per IP, never mixing IPs', async () => {
    rig.api.heldIps.add('10.0.0.7');
    rig.api.heldIps.add('10.0.0.8');
    rig.store.appendSamples([
      ...manySamples(2, T0, '10.0.0.7'),
      ...manySamples(2, T0 + 60_000, '10.0.0.8'),
      ...manySamples(1, T0 + 120_000, '10.0.0.7'),
    ]);
    await run();
    const sent = sentMetrics().map((request) => ({
      ip: request.body['collected_ip'],
      samples: (request.body['fast'] as unknown[]).length,
    }));
    // The oldest held IP goes first with everything held under it (3 samples), then the next IP.
    expect(sent).toEqual([
      { ip: '10.0.0.7', samples: 3 },
      { ip: '10.0.0.8', samples: 2 },
    ]);
    expect(rig.store.stats().pendingSamples).toBe(0);
  });

  it('carries collected_ip on the top-process and inventory streams too', async () => {
    rig.api.heldIps.add(OLD);
    rig.store.enqueueSnapshot({
      kind: 'top',
      sampleTime: T0,
      ip: OLD,
      body: {
        sample_time: iso(T0),
        by_cpu: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
        by_memory: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    rig.store.enqueueSnapshot({
      kind: 'inventory',
      sampleTime: T0,
      ip: OLD,
      body: {
        captured_at: iso(T0),
        processes: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    await run('top');
    await run('inventory');
    const bodies = rig.api.requests.map((request) => request.body);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body['reported_ip']).toBe(IP);
      expect(body['collected_ip']).toBe(OLD);
    }
    expect(rig.api.ledger.size).toBe(2);
  });

  it('drops and counts a held batch the API refuses (collected_ip_not_held) and carries on', async () => {
    // The server never saw the agent on OLD: the batch can never be accepted and must not block the queue.
    rig.store.appendSamples([
      ...manySamples(2, T0, OLD),
      ...manySamples(2, T0 + 60_000),
    ]);
    const steps = await run();
    expect(steps.map((step) => step.kind)).toEqual([
      'acknowledged',
      'rejected',
      'idle',
    ]);
    expect(rig.deliverer.counters.rejectedBatches).toBe(1);
    expect(rig.store.stats()).toMatchObject({
      pendingSamples: 0,
      batchCount: 0,
      rejectedBatchesTotal: 1,
    });
    expect(rig.api.stored).toHaveLength(2);
    expect(
      rig.log.some(
        (line) =>
          line.level === 'error' &&
          line.fields?.['code'] === 'collected_ip_not_held',
      ),
    ).toBe(true);
  });

  it('keeps the held data when the attempt fails for a retryable reason, and resends the same batch', async () => {
    rig.api.heldIps.add(OLD);
    rig.store.appendSamples(manySamples(2, T0, OLD));
    rig.api.enqueue({ kind: 'problem', code: 'storage_unavailable' });
    const first = await rig.deliverer.deliverOnce('metrics');
    expect(first.kind).toBe('retry');
    expect(rig.store.stats().batchCount).toBe(1);
    const retry = await rig.deliverer.deliverOnce('metrics');
    expect(retry.kind).toBe('acknowledged');
    const [a, b] = sentMetrics();
    expect(a?.body['batch_id']).toBe(b?.body['batch_id']);
    expect(b?.body['collected_ip']).toBe(OLD);
  });

  it('does not send held data while the agent has no verified IP', async () => {
    rig.ip = null;
    rig.store.appendSamples(manySamples(2, T0, OLD));
    expect(await rig.deliverer.deliverOnce('metrics')).toEqual({
      kind: 'no_ip',
    });
    expect(rig.api.requests).toHaveLength(0);
  });
});

describe('the three streams (AC6)', () => {
  it('delivers top and inventory snapshots through their own endpoints', async () => {
    rig.store.enqueueSnapshot({
      kind: 'top',
      sampleTime: T0,
      ip: IP,
      body: {
        sample_time: iso(T0),
        by_cpu: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
        by_memory: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    rig.store.enqueueSnapshot({
      kind: 'inventory',
      sampleTime: T0,
      ip: IP,
      body: {
        captured_at: iso(T0),
        processes: [{ pid: 4, name: 'node', cpu_pct: 1, mem_bytes: 10 }],
      },
    });
    expect((await run('top'))[0]).toMatchObject({
      kind: 'acknowledged',
      stream: 'top',
    });
    expect((await run('inventory'))[0]).toMatchObject({
      kind: 'acknowledged',
      stream: 'inventory',
    });
    expect(rig.api.requests.map((request) => request.path)).toEqual([
      '/api/v1/agent/processes/top',
      '/api/v1/agent/processes/inventory',
    ]);
  });
});
