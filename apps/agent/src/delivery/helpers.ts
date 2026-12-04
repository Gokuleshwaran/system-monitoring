// Shared setup of the delivery tests (E5-5 to E5-11): a real queue in a temporary directory, the batch builder,
// the fake API and a recording logger.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BatchBuilder } from '../batching/index.js';
import type { Logger, LogFields, LogLevel } from '../logging/types.js';
import { openQueue } from '../queue/index.js';
import type { NewSample, QueueStore } from '../queue/index.js';
import { FakeApi } from '../testing/fake-api.js';
import { Deliverer } from './deliverer.js';

export const IP = '10.0.0.11';
export const T0 = Date.parse('2026-12-04T10:00:00.002Z');
export const SERVER_NOW = new Date(T0 + 3_600_000);
export const iso = (ms: number): string => new Date(ms).toISOString();

export const fastSample = (ms: number, ip = IP): NewSample => ({
  kind: 'fast',
  sampleTime: ms,
  ip,
  body: { sample_time: iso(ms), cpu_pct: 12.5, mem_used_bytes: 1000 },
});

export const manySamples = (count: number, start = T0, ip = IP): NewSample[] =>
  Array.from({ length: count }, (_, index) =>
    fastSample(start + index * 2000, ip),
  );

export interface LogLine {
  readonly level: LogLevel;
  readonly component: string;
  readonly message: string;
  readonly fields: LogFields | undefined;
}

export function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    logger: {
      log(level, component, message, fields) {
        lines.push({ level, component, message, fields });
      },
    },
  };
}

export interface Rig {
  readonly dir: string;
  store: QueueStore;
  readonly api: FakeApi;
  readonly builder: BatchBuilder;
  readonly deliverer: Deliverer;
  readonly log: LogLine[];
  ip: string | null;
  /** Closes and reopens the queue file, like a restart. Returns the new store. */
  restart(): QueueStore;
  dispose(): void;
}

export function createRig(options: { ip?: string | null } = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'smd-delivery-'));
  const { logger, lines } = recordingLogger();
  const api = new FakeApi({ now: () => SERVER_NOW });
  const rig = {
    dir,
    store: openQueue({ dir }),
    api,
    log: lines,
    ip: options.ip === undefined ? IP : options.ip,
  } as unknown as Rig & {
    store: QueueStore;
    builder: BatchBuilder;
    deliverer: Deliverer;
  };
  const wire = (): void => {
    rig.builder = new BatchBuilder(rig.store);
    rig.deliverer = new Deliverer({
      store: rig.store,
      builder: rig.builder,
      poster: api,
      getIp: () => rig.ip,
      logger,
      now: () => new Date(T0 + 3_600_000 - 1000),
    });
  };
  wire();
  rig.restart = () => {
    rig.store.close();
    rig.store = openQueue({ dir });
    wire();
    return rig.store;
  };
  rig.dispose = () => {
    rig.store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return rig;
}
