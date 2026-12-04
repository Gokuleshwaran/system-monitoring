// The assembler's sink (E5-3, E5-7): writes finished samples and snapshots to the queue with the IP detected at
// collection time. Host metadata (`system`) is not queued; it travels in the heartbeat. Samples are skipped
// while there is no IP yet (the enrollment gate, docs/agent/queue-transport-design.md section 9). A write that
// fails (disk full, I/O error) never reaches the collectors: the data is counted as lost and collection goes on.
import type { Assembled } from '../assemble/assembler.js';
import type { Logger } from '../logging/types.js';
import type { NewSample, QueueStore } from '../queue/index.js';

export type SinkOutcome =
  | 'queued'
  | 'skipped_no_ip'
  | 'ignored'
  /** The queue could not be written; the data is lost and counted, collection goes on. */
  | 'write_failed';

export interface SinkStats {
  /** Items whose write failed since start. Not persisted: the database may be what failed. */
  readonly writeFailures: number;
}

export type QueueSink = ((assembled: Assembled) => SinkOutcome) & {
  stats(): SinkStats;
};

export interface QueueSinkOptions {
  /** The IP to tag collected data with, or null when none is known (nothing is queued then). */
  readonly getIp: () => string | null;
  /** For the rate-limited warning when a write fails. */
  readonly logger?: Logger;
  readonly now?: () => number;
}

const LOG_INTERVAL_MS = 60_000;

function toTime(timestamp: string): number {
  return Date.parse(timestamp);
}

function sqliteCode(error: unknown): string {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? `sqlite_${code}` : 'unknown';
}

export function createQueueSink(
  store: QueueStore,
  options: QueueSinkOptions,
): QueueSink {
  let writeFailures = 0;
  let lastLogged = Number.NEGATIVE_INFINITY;
  const now = options.now ?? Date.now;

  const write = (
    assembled: Exclude<Assembled, { kind: 'system' }>,
    ip: string,
  ): number => {
    switch (assembled.kind) {
      case 'fast':
      case 'slow': {
        const sample: NewSample = {
          kind: assembled.kind,
          sampleTime: toTime(assembled.sample.sample_time),
          ip,
          body: assembled.sample,
        };
        store.appendSamples([sample]);
        return 1;
      }
      case 'devices':
        return store.appendSamples(
          assembled.samples.map((sample) => ({
            kind: 'devices' as const,
            sampleTime: toTime(sample.sample_time),
            ip,
            body: sample,
          })),
        );
      case 'top':
        store.enqueueSnapshot({
          kind: 'top',
          sampleTime: toTime(assembled.snapshot.sample_time),
          ip,
          body: assembled.snapshot,
        });
        return 1;
      case 'inventory':
        store.enqueueSnapshot({
          kind: 'inventory',
          sampleTime: assembled.capturedAt.getTime(),
          ip,
          body: {
            captured_at: assembled.capturedAt.toISOString(),
            processes: assembled.processes,
          },
        });
        return 1;
    }
  };

  const sink = ((assembled: Assembled): SinkOutcome => {
    if (assembled.kind === 'system') return 'ignored';
    const ip = options.getIp();
    if (ip === null) return 'skipped_no_ip';
    try {
      write(assembled, ip);
      return 'queued';
    } catch (error) {
      writeFailures +=
        assembled.kind === 'devices' ? assembled.samples.length : 1;
      const time = now();
      if (time - lastLogged >= LOG_INTERVAL_MS) {
        lastLogged = time;
        options.logger?.log(
          'error',
          'queue',
          'A sample could not be written to the queue and was lost',
          {
            kind: assembled.kind,
            sqlite: sqliteCode(error),
            write_failures: writeFailures,
          },
        );
      }
      return 'write_failed';
    }
  }) as QueueSink;
  sink.stats = () => ({ writeFailures });
  return sink;
}
