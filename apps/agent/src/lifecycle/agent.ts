import type {
  Collector,
  CollectorResult,
  PlatformAdapter,
} from '../collectors/types.js';
import { unavailable } from '../collectors/types.js';
import type { Logger } from '../logging/types.js';

type StopHook = () => void | Promise<void>;

/**
 * The running agent: the selected platform's collectors plus the shutdown hooks (timers, queues and the
 * transport register theirs in later stories). Collection is kept apart from transport, queue and security code.
 */
export class Agent {
  private readonly stopHooks: StopHook[] = [];
  private stopping: Promise<void> | undefined;

  constructor(
    readonly adapter: PlatformAdapter,
    private readonly logger: Logger,
  ) {}

  get collectors(): readonly Collector[] {
    return this.adapter.collectors;
  }

  /**
   * Runs one collector. A collector that throws is logged and reported as unavailable; it never reaches the
   * caller or the other collectors (E4-2, AC3).
   */
  async runCollector<T>(collector: Collector<T>): Promise<CollectorResult<T>> {
    try {
      return await collector.collect();
    } catch (error) {
      // Only the message is logged: an error object could carry paths or other host data.
      this.logger.log(
        'error',
        'collector',
        `Collector ${collector.id} failed`,
        {
          collector: collector.id,
          error: error instanceof Error ? error.message : 'unknown error',
        },
      );
      return unavailable('error', 'collector threw');
    }
  }

  /** Runs every collector of the adapter in isolation; one failure does not affect the others. */
  async runAll(): Promise<Map<string, CollectorResult<unknown>>> {
    const results = await Promise.all(
      this.collectors.map(
        async (collector) =>
          [collector.id, await this.runCollector(collector)] as const,
      ),
    );
    return new Map(results);
  }

  /** Registers something to stop on shutdown. Hooks run in reverse order of registration. */
  onStop(hook: StopHook): void {
    this.stopHooks.push(hook);
  }

  /** Stops the agent. Safe to call more than once; every hook runs even if an earlier one fails. */
  stop(): Promise<void> {
    this.stopping ??= this.runStopHooks();
    return this.stopping;
  }

  private async runStopHooks(): Promise<void> {
    for (const hook of [...this.stopHooks].reverse()) {
      try {
        await hook();
      } catch (error) {
        this.logger.log('error', 'lifecycle', 'A stop hook failed', {
          error: error instanceof Error ? error.message : 'unknown error',
        });
      }
    }
  }
}
