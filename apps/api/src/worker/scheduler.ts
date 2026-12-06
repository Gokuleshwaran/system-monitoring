// Runs a cycle every 15 seconds, aligned to the epoch (so all instances tick together), never two at once: a cycle
// that is still running when the next tick comes makes that tick a skip (logged), not a second cycle.
import type { Logger } from '../logging/logger.js';
import { BUCKET_MS } from './buckets.js';

export interface Scheduler {
  /** Stops the timer and waits for the cycle in flight. Safe to call twice. */
  stop(): Promise<void>;
}

export interface SchedulerOptions {
  readonly run: () => Promise<void>;
  readonly logger: Logger;
  readonly now?: () => number;
}

/** Milliseconds until the next epoch-aligned tick (a full period when exactly on a tick). */
export function msUntilNextTick(nowMs: number): number {
  return BUCKET_MS - (nowMs % BUCKET_MS);
}

export function startScheduler(options: SchedulerOptions): Scheduler {
  const now = options.now ?? Date.now;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(tick, msUntilNextTick(now()));
    timer.unref?.();
  };
  const tick = (): void => {
    if (running !== undefined) {
      options.logger.warn(
        {},
        'Evaluation cycle skipped: the previous one is still running',
      );
    } else {
      running = options
        .run()
        .catch((error: unknown) => {
          // One failed cycle changes nothing and the next tick tries again.
          options.logger.error({ error }, 'Evaluation cycle failed');
        })
        .finally(() => {
          running = undefined;
        });
    }
    schedule();
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
    },
  };
}
