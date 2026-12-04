// Keeps the queue within its limits (E5-7): called every tick, also while delivery is backing off, so a long
// outage can never fill the disk. The limits come from the live configuration (`queue.max_bytes`,
// `queue.max_age_hours`), which the heartbeat can change. A drop is logged once a minute at most, with the
// dropped time range and counts and never any sample content.
import type { Logger } from '../logging/types.js';
import type { DroppedRange, QueueStore } from './store.js';

const LOG_INTERVAL_MS = 60_000;

export interface QueueGuardDeps {
  readonly store: QueueStore;
  readonly limits: () => {
    readonly maxBytes: number;
    readonly maxAgeHours: number;
  };
  readonly logger: Logger;
  readonly now?: () => number;
}

export function createQueueGuard(deps: QueueGuardDeps): () => DroppedRange[] {
  const now = deps.now ?? Date.now;
  let lastLogged = Number.NEGATIVE_INFINITY;
  const unlogged = new Map<DroppedRange['reason'], DroppedRange>();

  return () => {
    const limits = deps.limits();
    const time = now();
    const dropped = deps.store.enforceLimits({
      maxBytes: limits.maxBytes,
      maxAgeMs: limits.maxAgeHours * 3_600_000,
      now: time,
    });
    for (const range of dropped) {
      const before = unlogged.get(range.reason);
      unlogged.set(
        range.reason,
        before === undefined
          ? range
          : {
              reason: range.reason,
              samples: before.samples + range.samples,
              bytes: before.bytes + range.bytes,
              firstSampleTime: Math.min(
                before.firstSampleTime,
                range.firstSampleTime,
              ),
              lastSampleTime: Math.max(
                before.lastSampleTime,
                range.lastSampleTime,
              ),
            },
      );
    }
    if (unlogged.size > 0 && time - lastLogged >= LOG_INTERVAL_MS) {
      lastLogged = time;
      for (const range of unlogged.values()) {
        deps.logger.log(
          'warn',
          'queue',
          'Queue limit reached; the oldest samples were dropped',
          {
            reason: range.reason,
            dropped_samples: range.samples,
            from: new Date(range.firstSampleTime).toISOString(),
            to: new Date(range.lastSampleTime).toISOString(),
            dropped_samples_total: deps.store.stats().droppedSamplesTotal,
          },
        );
      }
      unlogged.clear();
    }
    return dropped;
  };
}
