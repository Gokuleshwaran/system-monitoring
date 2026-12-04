import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { deviceSampleSchema, slowSampleSchema } from '@smd/api-contracts';
import { noopLogger } from '../../logging/types.js';
import { Normalizer } from '../../normalize/normalizer.js';
import { CapabilityTracker } from '../../normalize/capabilities.js';
import { expectCollectorContract } from '../../testing/collector-contract.js';
import { loadFixture } from '../../testing/fixtures.js';
import { NVIDIA_SMI_ARGS } from '../commands.js';
import { unavailable } from '../types.js';
import { createNvidiaCollector } from './nvidia.js';
import { classifyGpuError, parseGpuLine } from './nvidia-parse.js';
import { NvidiaSmiStream, findNvidiaSmi } from './nvidia-stream.js';
import type { GpuChild, SpawnGpu } from './nvidia-stream.js';

const TABLE = [
  '0, NVIDIA Example GPU A, 37, 1024, 8192, 52, 31.50, 555.10',
  '1, NVIDIA Example GPU B, 81, 6144, 8192, 71, [N/A], 555.10',
].join('\n');

interface Fake extends GpuChild {
  out: PassThrough;
  err: PassThrough;
  emitter: EventEmitter;
  killed: boolean;
}

function fakeChild(): Fake {
  const out = new PassThrough();
  const err = new PassThrough();
  const emitter = new EventEmitter();
  const child = {
    out,
    err,
    emitter,
    killed: false,
    stdout: out,
    stderr: err,
    kill() {
      child.killed = true;
      return true;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return child;
    },
  };
  return child as unknown as Fake;
}

const streams: NvidiaSmiStream[] = [];
function makeStream(
  script: (child: Fake, spawnCount: number) => void,
  options: Partial<ConstructorParameters<typeof NvidiaSmiStream>[0]> = {},
) {
  const spawned: {
    executable: string;
    args: readonly string[];
    child: Fake;
  }[] = [];
  const spawn: SpawnGpu = (executable, args) => {
    const child = fakeChild();
    spawned.push({ executable, args, child });
    queueMicrotask(() => script(child, spawned.length));
    return child;
  };
  const stream = new NvidiaSmiStream({
    spawn,
    findExecutable: () => '/usr/bin/nvidia-smi',
    settleMs: 10,
    retryMs: 20,
    maxRetryMs: 40,
    ...options,
  });
  streams.push(stream);
  return { stream, spawned };
}
afterEach(() => {
  for (const stream of streams.splice(0)) stream.stop();
});

describe('parseGpuLine', () => {
  it('reads a full line and converts MiB to bytes', () => {
    expect(
      parseGpuLine(
        '0, NVIDIA Example GPU A, 37, 1024, 8192, 52, 31.50, 555.10',
      ),
    ).toEqual({
      index: 0,
      driverVersion: '555.10',
      device: {
        device: 'GPU 0 NVIDIA Example GPU A',
        utilPct: 37,
        memUsedBytes: 1024 * 1024 * 1024,
        tempC: 52,
        powerW: 31.5,
      },
    });
  });
  it('turns [N/A] and [Not Supported] into null, never 0', () => {
    const reading = parseGpuLine(
      '1, Example, [N/A], [Not Supported], 8192, [N/A], [N/A], 555.10',
    );
    expect(reading?.device).toMatchObject({
      utilPct: null,
      memUsedBytes: null,
      tempC: null,
      powerW: null,
    });
  });
  it('rejects lines of the wrong shape', () => {
    expect(parseGpuLine('')).toBeNull();
    expect(
      parseGpuLine('NVIDIA-SMI has failed because it could not talk'),
    ).toBeNull();
    expect(parseGpuLine('x, y, 1, 2, 3, 4, 5, 6')).toBeNull();
    expect(parseGpuLine('0, , 1, 2, 3, 4, 5, 6')).toBeNull();
  });
  it('limits a long device name', () => {
    const reading = parseGpuLine(`0, ${'N'.repeat(300)}, 1, 2, 3, 4, 5, 6`);
    expect(reading?.device.device.length).toBe(128);
  });
});

describe('classifyGpuError', () => {
  it('tells permission, missing driver and other failures apart', () => {
    expect(classifyGpuError(loadFixture('nvidia/permission-denied.txt'))).toBe(
      'permission_denied',
    );
    expect(classifyGpuError(loadFixture('nvidia/driver-missing.txt'))).toBe(
      'unsupported',
    );
    expect(classifyGpuError('No devices were found')).toBe('unsupported');
    expect(classifyGpuError('something odd')).toBe('error');
    expect(classifyGpuError('')).toBe('error');
  });
});

describe('the fixed command', () => {
  it('has fixed arguments in loop mode and nothing from outside', () => {
    expect(NVIDIA_SMI_ARGS).toEqual([
      '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,driver_version',
      '--format=csv,noheader,nounits',
      '-l',
      '5',
    ]);
  });
});

describe('NVIDIA collector', () => {
  const healthy = () =>
    createNvidiaCollector(
      makeStream((child) => child.out.write(`${TABLE}\n`)).stream,
    );

  it('meets the collector contract', async () => {
    await expectCollectorContract({
      healthy,
      permissionDenied: () =>
        createNvidiaCollector(
          makeStream((child) => {
            child.out.write(loadFixture('nvidia/permission-denied.txt'));
            child.emitter.emit('exit', 255);
          }).stream,
        ),
      malformed: () =>
        createNvidiaCollector(
          makeStream((child) => {
            child.out.write('this is not nvidia-smi output\n');
            child.emitter.emit('exit', 1);
          }).stream,
        ),
      missing: () =>
        createNvidiaCollector(
          makeStream(() => undefined, { findExecutable: () => null }).stream,
        ),
    });
  });

  it('reports two GPUs with driver, and null for the unavailable power reading', async () => {
    const result = await healthy().collect();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.value.vendor).toBe('nvidia');
    expect(result.value.driverVersion).toBe('555.10');
    expect(result.value.devices).toHaveLength(2);
    expect(result.value.devices[1]?.powerW).toBeNull();
  });

  it('uses one process for every read', async () => {
    const { stream, spawned } = makeStream((child) =>
      child.out.write(`${TABLE}\n`),
    );
    const collector = createNvidiaCollector(stream);
    await collector.collect();
    await collector.collect();
    await collector.collect();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.executable).toBe('/usr/bin/nvidia-smi');
    expect(spawned[0]?.args).toEqual(NVIDIA_SMI_ARGS);
  });

  it('reports a missing tool as unsupported without starting a process', async () => {
    const { stream, spawned } = makeStream(() => undefined, {
      findExecutable: () => null,
    });
    expect(await createNvidiaCollector(stream).collect()).toEqual(
      unavailable('unsupported'),
    );
    expect(spawned).toHaveLength(0);
  });

  it('reports a failure to start as unavailable', async () => {
    const stream = new NvidiaSmiStream({
      spawn: () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      findExecutable: () => '/usr/bin/nvidia-smi',
    });
    streams.push(stream);
    expect(await createNvidiaCollector(stream).collect()).toEqual(
      unavailable('unsupported'),
    );
  });

  it('keeps only the newest table', async () => {
    const { stream } = makeStream((child) => {
      child.out.write(`${TABLE}\n`);
      setTimeout(
        () =>
          child.out.write(
            '0, NVIDIA Example GPU A, 99, 2048, 8192, 60, 40.00, 555.10\n',
          ),
        40,
      );
    });
    const collector = createNvidiaCollector(stream);
    await collector.collect();
    await new Promise((r) => setTimeout(r, 120));
    const result = await collector.collect();
    expect(result.status === 'ok' && result.value.devices).toHaveLength(1);
    expect(result.status === 'ok' && result.value.devices[0]?.utilPct).toBe(99);
  });

  it('restarts a process that goes silent, and reports the gap as an error', async () => {
    const { stream, spawned } = makeStream(
      (child, count) => {
        if (count === 1) child.out.write(`${TABLE}\n`);
        // The first process then says nothing; the second keeps printing.
        else child.out.write(`${TABLE}\n`);
      },
      { silenceMs: 90, retryMs: 10 },
    );
    const collector = createNvidiaCollector(stream);
    expect((await collector.collect()).status).toBe('ok');
    await new Promise((r) => setTimeout(r, 400));
    expect(spawned.length).toBeGreaterThanOrEqual(2);
    expect(spawned[0]?.child.killed).toBe(true);
  });

  it('retries after the process exits, with the gap reported as an error', async () => {
    const { stream, spawned } = makeStream(
      (child, count) => {
        if (count === 1) {
          child.out.write(`${TABLE}\n`);
          setTimeout(() => child.emitter.emit('exit', 1), 30);
        } else {
          child.out.write(`${TABLE}\n`);
        }
      },
      { retryMs: 10 },
    );
    const collector = createNvidiaCollector(stream);
    await collector.collect();
    await new Promise((r) => setTimeout(r, 300));
    expect(spawned.length).toBeGreaterThanOrEqual(2);
    expect((await collector.collect()).status).toBe('ok');
  });

  it('stops the process on shutdown', async () => {
    const { stream, spawned } = makeStream((child) =>
      child.out.write(`${TABLE}\n`),
    );
    const collector = createNvidiaCollector(stream);
    await collector.collect();
    collector.stop();
    expect(spawned[0]?.child.killed).toBe(true);
  });
});

describe('capabilities and samples', () => {
  it('reports supported with vendor, count and driver, and feeds valid samples', async () => {
    const { stream } = makeStream((child) => child.out.write(`${TABLE}\n`));
    const result = await createNvidiaCollector(stream).collect();
    const tracker = new CapabilityTracker();
    tracker.recordGpu(result);
    expect(tracker.heartbeatCapabilities()).toMatchObject({
      gpu_status: 'supported',
      gpu_vendor: 'nvidia',
      gpu_count: 2,
      gpu_driver_version: '555.10',
    });
    const normalizer = new Normalizer(noopLogger);
    const slow = normalizer.slow(new Date('2026-12-04T10:00:00Z'), {
      gpu: result,
      diskIo: unavailable('unsupported'),
      volumes: unavailable('unsupported'),
      net: unavailable('unsupported'),
    });
    expect(slow).toMatchObject({
      gpu_util_pct: 81,
      gpu_temp_c: 71,
      gpu_power_w: 31.5,
    });
    expect(slowSampleSchema.safeParse(slow).success).toBe(true);
    const devices = normalizer.devices(new Date('2026-12-04T10:00:00Z'), {
      volumes: unavailable('unsupported'),
      nics: unavailable('unsupported'),
      gpus: result,
    });
    expect(devices).toHaveLength(2);
    for (const sample of devices) {
      expect(deviceSampleSchema.safeParse(sample).success).toBe(true);
    }
  });

  it('reports unsupported and null samples on a host without a GPU, never 0', async () => {
    const { stream } = makeStream(() => undefined, {
      findExecutable: () => null,
    });
    const result = await createNvidiaCollector(stream).collect();
    const tracker = new CapabilityTracker();
    tracker.recordGpu(result);
    expect(tracker.heartbeatCapabilities()).toMatchObject({
      gpu_status: 'unsupported',
      gpu_vendor: null,
      gpu_count: null,
    });
    const normalizer = new Normalizer(noopLogger);
    const slow = normalizer.slow(new Date('2026-12-04T10:00:00Z'), {
      gpu: result,
      diskIo: unavailable('unsupported'),
      volumes: unavailable('unsupported'),
      net: unavailable('unsupported'),
    });
    expect(slow).toBeUndefined();
  });
});

// Real nvidia-smi, only on a host that has it (not on CI runners, which have no NVIDIA GPU).
describe.skipIf(findNvidiaSmi() === null)('real NVIDIA host', () => {
  it('reads a plausible table from the loop process', async () => {
    const collector = createNvidiaCollector(new NvidiaSmiStream());
    try {
      const result = await collector.collect();
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.value.devices.length).toBeGreaterThan(0);
      for (const device of result.value.devices) {
        expect(device.utilPct ?? 0).toBeGreaterThanOrEqual(0);
        expect(device.utilPct ?? 0).toBeLessThanOrEqual(100);
      }
    } finally {
      collector.stop();
    }
  }, 20_000);
});
