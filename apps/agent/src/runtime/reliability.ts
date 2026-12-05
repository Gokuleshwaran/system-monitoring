// The reliability runtime (E5-10): wires the queue, the sink, the delivery loop, the heartbeat, the overflow
// guard and the clock checks into one unit with one start and one stop. Collectors write through `sink`; the
// transport and the credential store are passed in (the credential store and enrollment are E6, so the running
// agent does not create this yet).
//
// Shutdown order matters: stop the collectors first (they register their stop hook AFTER this one, and hooks run
// in reverse order), then `stop()` here: heartbeat and delivery stop ticking, the request in flight gets
// `shutdownDeadlineMs` to finish and is then abandoned (its batch stays queued and goes out again, with the
// same batch id, at the next start), and only then is the database closed.
import type { Capabilities, HeartbeatRequest } from '@smd/api-contracts';
import { ClockJumpDetector, ClockSkewTracker } from '../clock/index.js';
import type { SkewStatus } from '../clock/index.js';
import type { LiveConfig } from '../config/live-config.js';
import { BatchBuilder, createQueueSink } from '../batching/index.js';
import type { QueueSink } from '../batching/index.js';
import { Backoff, Deliverer, DeliveryLoop } from '../delivery/index.js';
import type { DeliveryCounters } from '../delivery/index.js';
import { AgentIdentity, HeartbeatSender } from '../heartbeat/index.js';
import type { Agent } from '../lifecycle/agent.js';
import type { Logger } from '../logging/types.js';
import type { PrimaryIp } from '../network/primary-ip.js';
import { createQueueGuard, openQueue } from '../queue/index.js';
import type { QueueStats, QueueStore } from '../queue/index.js';
import type {
  CredentialProvider,
  PauseReason,
  Poster,
} from '../transport/index.js';

export const DEFAULT_SHUTDOWN_DEADLINE_MS = 5000;

export interface ReliabilityDeps {
  readonly queueDir: string;
  readonly credentials: CredentialProvider;
  readonly poster: Poster;
  readonly config: LiveConfig;
  readonly logger: Logger;
  readonly agentVersion: string;
  readonly detectIp: () => Promise<PrimaryIp>;
  readonly capabilities: () => Capabilities;
  readonly system?: () => HeartbeatRequest['system'];
  /** Registers the stop hook with the agent's lifecycle. */
  readonly agent?: Agent;
  /** The server changed the configuration: the scheduler re-reads its intervals here. */
  readonly onConfigApplied?: (changed: readonly string[]) => void;
  readonly onReEnroll?: () => void;
  /** An admin asked for a credential rotation (the rotation manager handles it). */
  readonly onRotateRequested?: () => void;
  /** The credential was revoked: sending has stopped and the data stays queued. */
  readonly onRevoked?: () => void;
  readonly shutdownDeadlineMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly minGapMs?: number;
  readonly wallMs?: () => number;
  readonly monotonicMs?: () => number;
}

export interface ReliabilityStatus {
  readonly queue: QueueStats;
  readonly delivery: DeliveryLoop['status'];
  readonly counters: DeliveryCounters;
  readonly skew: SkewStatus;
  readonly verifiedIp: string | null;
  readonly heartbeatFailures: number;
  readonly sinkWriteFailures: number;
  readonly paused: PauseReason | null;
}

export interface ReliabilityRuntime {
  readonly store: QueueStore;
  /** Give this to the sample assembler as its `emit`. */
  readonly sink: QueueSink;
  readonly identity: AgentIdentity;
  readonly loop: DeliveryLoop;
  readonly heartbeat: HeartbeatSender;
  start(): void;
  /** Stops everything within the deadline and closes the queue. Safe to call twice. */
  stop(): Promise<void>;
  status(): ReliabilityStatus;
}

export function createReliabilityRuntime(
  deps: ReliabilityDeps,
): ReliabilityRuntime {
  const { logger, config } = deps;
  const store = openQueue({ dir: deps.queueDir });
  const report = store.report;
  logger.log('info', 'queue', 'Queue opened', {
    schema_version: report.schemaVersion,
    recovered_in_flight_batches: report.recoveredInFlightBatches,
    recovered_from_corruption: report.recoveredFromCorruption,
    corrupt_file: report.corruptFileName,
    permissions: report.permissions,
  });
  if (report.recoveredFromCorruption) {
    logger.log(
      'error',
      'queue',
      'The queue file was damaged and was replaced; the data in it is lost',
      {
        corrupt_file: report.corruptFileName,
      },
    );
  }

  const controller = new AbortController();
  const identity = new AgentIdentity(store, deps.credentials);
  const sink = createQueueSink(store, {
    getIp: () => identity.collectionIp(),
    logger,
  });
  const builder = new BatchBuilder(store, deps.now ? { now: deps.now } : {});
  const deliverer = new Deliverer({
    store,
    builder,
    poster: deps.poster,
    getIp: () => identity.deliveryIp(),
    logger,
    signal: controller.signal,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const skew = new ClockSkewTracker(logger);
  let paused: PauseReason | null = null;

  // The heartbeat and the loop need each other (a mismatch asks for a heartbeat, a revoked heartbeat stops
  // the loop); the closures below are only called after both exist.
  const refs: { loop?: DeliveryLoop } = {};
  const heartbeat = new HeartbeatSender({
    poster: deps.poster,
    store,
    config,
    identity,
    detectIp: deps.detectIp,
    capabilities: deps.capabilities,
    ...(deps.system ? { system: deps.system } : {}),
    agentVersion: deps.agentVersion,
    logger,
    signal: controller.signal,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.random ? { random: deps.random } : {}),
    onClockReading: (reading) => skew.record(reading.skewMs),
    onConfigApplied: (changed) => deps.onConfigApplied?.(changed),
    onReEnroll: () => deps.onReEnroll?.(),
    ...(deps.onRotateRequested
      ? { onRotateRequested: deps.onRotateRequested }
      : {}),
    onRevoked: () => {
      refs.loop?.revoke();
      deps.onRevoked?.();
    },
    onPaused: (reason) => {
      paused = reason;
    },
  });
  const guard = createQueueGuard({
    store,
    logger,
    limits: () => ({
      maxBytes: config.get().queue.max_bytes,
      maxAgeHours: config.get().queue.max_age_hours,
    }),
    // The age limit must follow the same injected clock as the rest of the runtime.
    ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
  });
  const jump = new ClockJumpDetector(
    logger,
    () => {
      skew.reset();
      void heartbeat.beat();
    },
    deps.wallMs,
    deps.monotonicMs,
  );
  const loop = new DeliveryLoop({
    deliverer,
    backoff: new Backoff(deps.random ? { random: deps.random } : {}),
    logger,
    maintenance: () => {
      guard();
      jump.check();
    },
    onIpMismatch: async () => {
      await heartbeat.beat();
    },
    batchIntervalMs: () => config.get().intervals_s.batch * 1000,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.minGapMs === undefined ? {} : { minGapMs: deps.minGapMs }),
  });

  refs.loop = loop;

  let stopping: Promise<void> | undefined;
  const runtime: ReliabilityRuntime = {
    store,
    sink,
    identity,
    loop,
    heartbeat,
    start() {
      heartbeat.start();
      loop.start();
    },
    stop() {
      stopping ??= (async () => {
        const deadline =
          deps.shutdownDeadlineMs ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
        // The request in flight may finish; after the deadline it is abandoned and its batch stays queued.
        const timer = setTimeout(() => controller.abort(), deadline);
        try {
          await Promise.all([heartbeat.stop(), loop.stop()]);
        } finally {
          clearTimeout(timer);
          store.close();
        }
        logger.log('info', 'queue', 'Queue closed', {});
      })();
      return stopping;
    },
    status() {
      return {
        queue: store.stats(),
        delivery: loop.status,
        counters: deliverer.counters,
        skew: skew.status(),
        verifiedIp: identity.verifiedIp,
        heartbeatFailures: heartbeat.consecutiveFailures,
        sinkWriteFailures: sink.stats().writeFailures,
        paused,
      };
    },
  };
  deps.agent?.onStop(() => runtime.stop());
  return runtime;
}
