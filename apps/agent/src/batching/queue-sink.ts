// The assembler's sink (E5-3): writes finished samples and snapshots to the queue with the IP detected at
// collection time. Host metadata (`system`) is not queued; it travels in the heartbeat. Samples are skipped
// while there is no IP yet (the enrollment gate, docs/agent/queue-transport-design.md section 9).
import type { Assembled } from '../assemble/assembler.js';
import type { NewSample, QueueStore } from '../queue/index.js';

export type SinkOutcome = 'queued' | 'skipped_no_ip' | 'ignored';

export interface QueueSinkOptions {
  /** The IP to tag collected data with, or null when none is known (nothing is queued then). */
  readonly getIp: () => string | null;
}

function toTime(timestamp: string): number {
  return Date.parse(timestamp);
}

export function createQueueSink(
  store: QueueStore,
  options: QueueSinkOptions,
): (assembled: Assembled) => SinkOutcome {
  return (assembled) => {
    if (assembled.kind === 'system') return 'ignored';
    const ip = options.getIp();
    if (ip === null) return 'skipped_no_ip';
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
        break;
      }
      case 'devices':
        store.appendSamples(
          assembled.samples.map((sample) => ({
            kind: 'devices' as const,
            sampleTime: toTime(sample.sample_time),
            ip,
            body: sample,
          })),
        );
        break;
      case 'top':
        store.enqueueSnapshot({
          kind: 'top',
          sampleTime: toTime(assembled.snapshot.sample_time),
          ip,
          body: assembled.snapshot,
        });
        break;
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
        break;
    }
    return 'queued';
  };
}
