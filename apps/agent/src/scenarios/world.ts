// A simulated agent and API for the reliability scenarios (E5-11). Time is a number the test advances: the
// collector clock, the server clock, the backoff, the heartbeat and the overflow guard all read it, so a
// 24-hour outage runs in milliseconds and every run is repeatable. The queue is a real SQLite file; the
// delivery code is the production code. The transport is either the in-process fake or the real HTTPS client
// against the fake API on a socket.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import type { AgentConfig, Capabilities } from '@smd/api-contracts';
import type { Assembled } from '../assemble/assembler.js';
import { BatchBuilder, createQueueSink } from '../batching/index.js';
import type { QueueSink } from '../batching/index.js';
import { LiveConfig } from '../config/live-config.js';
import { Backoff, Deliverer, DeliveryLoop } from '../delivery/index.js';
import type { CycleResult } from '../delivery/index.js';
import { AgentIdentity, HeartbeatSender } from '../heartbeat/index.js';
import type { Logger } from '../logging/types.js';
import { createQueueGuard, openQueue } from '../queue/index.js';
import type { QueueStore } from '../queue/index.js';
import { FakeApi } from '../testing/fake-api.js';
import { staticCredentials } from '../transport/index.js';
import type { Poster } from '../transport/index.js';

export const START = Date.parse('2026-12-04T10:00:00.000Z');
export const TICK_MS = 5000;
export const HEARTBEAT_EVERY_TICKS = 3;

const CAPS: Capabilities = {
  gpu_status: 'unsupported',
  gpu_vendor: null,
  gpu_count: null,
  gpu_driver_version: null,
  has_load_average: false,
};

export interface WorldOptions {
  readonly ip?: string;
  readonly config?: Partial<AgentConfig['queue']>;
  /** Replaces the in-process fake transport (for the real HTTPS client). */
  readonly poster?: (world: World) => Poster;
  /** The API behind the transport; the world creates one on the world clock when not given. */
  readonly api?: FakeApi;
}

export class World {
  now = START;
  detectedIp: string;
  readonly dir = mkdtempSync(join(tmpdir(), 'smd-world-'));
  readonly api: FakeApi;
  readonly log: Array<{ level: string; message: string; fields: unknown }> = [];
  readonly collected: number[] = [];
  readonly config: LiveConfig;
  store!: QueueStore;
  sink!: QueueSink;
  identity!: AgentIdentity;
  deliverer!: Deliverer;
  loop!: DeliveryLoop;
  heartbeat!: HeartbeatSender;
  private ticks = 0;
  private readonly poster: Poster;
  private readonly logger: Logger = {
    log: (level, _component, message, fields) => {
      this.log.push({ level, message, fields });
    },
  };

  constructor(private readonly options: WorldOptions = {}) {
    this.detectedIp = options.ip ?? '10.0.0.11';
    this.api = options.api ?? new FakeApi({ now: () => new Date(this.now) });
    this.poster = options.poster ? options.poster(this) : this.api;
    this.config = new LiveConfig({
      ...DEFAULT_AGENT_CONFIG,
      queue: { ...DEFAULT_AGENT_CONFIG.queue, ...options.config },
    });
    // The server is at version 0 like a fresh agent: it never overrides the test's local limits.
    this.api.serverConfig = { version: 0, config: DEFAULT_AGENT_CONFIG };
    this.build();
  }

  /** (Re)creates every component around a freshly opened queue: a process start. */
  private build(): void {
    this.store = openQueue({ dir: this.dir, now: () => new Date(this.now) });
    this.identity = new AgentIdentity(
      this.store,
      staticCredentials('agent-1', 'secret'),
    );
    this.sink = createQueueSink(this.store, {
      getIp: () => this.identity.collectionIp(),
      logger: this.logger,
      now: () => this.now,
    });
    const builder = new BatchBuilder(this.store, {
      now: () => new Date(this.now),
    });
    this.deliverer = new Deliverer({
      store: this.store,
      builder,
      poster: this.poster,
      getIp: () => this.identity.deliveryIp(),
      logger: this.logger,
      now: () => new Date(this.now),
    });
    this.heartbeat = new HeartbeatSender({
      poster: this.poster,
      store: this.store,
      config: this.config,
      identity: this.identity,
      detectIp: async () => ({
        ok: true,
        ipv4: this.detectedIp,
        interface: 'eth0',
      }),
      capabilities: () => CAPS,
      agentVersion: '0.0.0-scenario',
      logger: this.logger,
      now: () => new Date(this.now),
      uptimeSeconds: () => (this.now - START) / 1000,
      onRevoked: () => this.loop.revoke(),
    });
    this.loop = new DeliveryLoop({
      deliverer: this.deliverer,
      backoff: new Backoff({ random: () => 0.999999 }),
      logger: this.logger,
      batchIntervalMs: () => TICK_MS,
      now: () => this.now,
      sleep: async () => undefined,
      onIpMismatch: async () => {
        await this.heartbeat.beat();
      },
    });
    this.guard = createQueueGuard({
      store: this.store,
      logger: this.logger,
      now: () => this.now,
      limits: () => ({
        maxBytes: this.config.get().queue.max_bytes,
        maxAgeHours: this.config.get().queue.max_age_hours,
      }),
    });
  }

  private guard!: () => unknown;

  /** The process is stopped and started again: same queue file, new everything else. */
  restart(): void {
    this.store.close();
    this.build();
  }

  dispose(): void {
    this.store.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private lastSampleTime = START - 86_400_000;

  /**
   * The host collects `count` CPU samples, one per two seconds, strictly after the previous one and ending
   * no later than a minute after the world clock. A test that collects more than the elapsed time allows
   * (which would put samples beyond the server's 5-minute window) fails here instead of in a confusing way.
   */
  collect(count: number): number[] {
    const times: number[] = [];
    let time = Math.max(
      this.lastSampleTime + 2000,
      this.now - (count - 1) * 2000,
    );
    for (let index = 0; index < count; index += 1) {
      if (time > this.now + 60_000) {
        throw new Error(
          'The test collected more samples than the elapsed time allows',
        );
      }
      const sample: Assembled = {
        kind: 'fast',
        sample: {
          sample_time: new Date(time).toISOString(),
          cpu_pct: 10,
          mem_used_bytes: 100,
        } as never,
      };
      if (this.sink(sample) === 'queued') {
        times.push(time);
        this.collected.push(time);
      }
      this.lastSampleTime = time;
      time += 2000;
    }
    return times;
  }

  /** One agent tick: housekeeping, a heartbeat every third tick, a delivery cycle; then five seconds pass. */
  async tick(): Promise<CycleResult> {
    this.guard();
    if (this.ticks % HEARTBEAT_EVERY_TICKS === 0) await this.heartbeat.beat();
    const result = await this.loop.runCycle();
    this.ticks += 1;
    this.now += TICK_MS;
    return result;
  }

  async tickUntil(done: () => boolean, maxTicks = 5000): Promise<number> {
    for (let count = 0; count < maxTicks; count += 1) {
      if (done()) return count;
      await this.tick();
    }
    throw new Error(`not done after ${maxTicks} ticks`);
  }

  get serverTimes(): number[] {
    return this.api.stored.map((iso) => Date.parse(iso));
  }
}

export function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
