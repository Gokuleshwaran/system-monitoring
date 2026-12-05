// The queue storage interface (E5-2). The delivery code depends on this, never on `node:sqlite`, so that another
// SQLite binding can replace it without touching the batch builder or the delivery loop (decision P).

export type SampleKind = 'fast' | 'slow' | 'devices';
export type GapReason = 'size' | 'age' | 'corrupt';

/** A finished, contract-valid sample as the assembler produced it. */
export interface NewSample {
  readonly kind: SampleKind;
  /** Epoch milliseconds UTC, exactly as collected. Never rewritten. */
  readonly sampleTime: number;
  /** The address detected when the sample was collected. */
  readonly ip: string;
  /** The contract object; stored as JSON. */
  readonly body: unknown;
}

/** The three independent delivery streams, each with its own endpoint and ledger rows. */
export type BatchStream = 'metrics' | 'top' | 'inventory';
export type SnapshotKind = 'top' | 'inventory';

/** A top-process snapshot or a process inventory. Replace-latest: only the newest unsent one is kept. */
export interface NewSnapshot {
  readonly kind: SnapshotKind;
  /** Epoch ms UTC: the snapshot's `sample_time` (top) or `captured_at` (inventory). */
  readonly sampleTime: number;
  readonly ip: string;
  readonly body: unknown;
}

export interface BatchLimits {
  /** At most this many rows in one batch (500 samples, 100 top snapshots, 1 inventory). */
  readonly maxItems: number;
  /** Stored sample bytes (plus one comma each) allowed in one batch, below the request body limit. */
  readonly maxBodyBytes: number;
}

export interface BatchItem {
  readonly kind: SampleKind | SnapshotKind;
  readonly sampleTime: number;
  /** The contract object, parsed from the stored JSON. */
  readonly body: unknown;
}

/** A frozen batch. Its `batchId` and `items` never change, however often it is retried. */
export interface StoredBatch {
  readonly batchId: string;
  readonly stream: BatchStream;
  /** The collection-time IP of every item (batches never mix IPs). */
  readonly ip: string;
  readonly state: 'ready' | 'in_flight';
  readonly attempts: number;
  readonly firstSampleTime: number;
  readonly lastSampleTime: number;
  /** Epoch ms the batch was frozen. */
  readonly createdAt: number;
  /** Local, persisted, increasing order of batch creation. Not sent to the API. */
  readonly seq: number;
  readonly items: readonly BatchItem[];
}

export interface NextBatchOptions {
  /**
   * The IP the agent is currently associated with. `nextBatch` returns or builds only batches of this IP; rows of
   * any other IP are held until `nextHeldBatch` delivers them under `collected_ip`
   * (docs/agent/queue-transport-design.md section 6).
   */
  readonly ip: string;
  readonly limits: BatchLimits;
  readonly newId: () => string;
  /** Epoch ms, injected for tests. */
  readonly now: number;
}

export interface LimitOptions {
  /** The queue size limit in bytes (`queue.max_bytes`). */
  readonly maxBytes: number;
  /** The age limit in milliseconds (`queue.max_age_hours`). */
  readonly maxAgeMs: number;
  /** Epoch ms, injected for tests. */
  readonly now: number;
}

/** What one enforcement pass dropped for one reason. */
export interface DroppedRange {
  readonly reason: 'size' | 'age';
  readonly samples: number;
  readonly bytes: number;
  readonly firstSampleTime: number;
  readonly lastSampleTime: number;
}

export interface QueueStats {
  readonly pendingSamples: number;
  readonly batchCount: number;
  /** Used database pages times the page size: the figure the size limit is checked against. */
  readonly sizeBytes: number;
  /** Epoch ms of the oldest sample still queued, or null when it is empty. */
  readonly oldestSampleTime: number | null;
  readonly droppedSamplesTotal: number;
  readonly rejectedBatchesTotal: number;
}

export interface GapRecord {
  readonly id: number;
  readonly firstSampleTime: number | null;
  readonly lastSampleTime: number | null;
  readonly droppedSamples: number | null;
  readonly droppedBytes: number | null;
  readonly reason: GapReason;
  readonly recordedAt: number;
}

/** What the startup checks found. Logged by the caller; never contains payload data. */
export interface QueueOpenReport {
  readonly schemaVersion: number;
  readonly migratedFrom: number;
  /** True when the file was corrupt and has been moved aside to start a new one. */
  readonly recoveredFromCorruption: boolean;
  /** The name (not the path) of the moved-aside file, when there was one. */
  readonly corruptFileName: string | null;
  /** Batches that were in flight when the previous process stopped; they are `ready` again with the same id. */
  readonly recoveredInFlightBatches: number;
  /** Whether the file mode could be restricted to the owner (POSIX). Windows relies on the directory ACL. */
  readonly permissions: 'restricted' | 'inherited-from-directory';
}

export interface QueueStore {
  readonly report: QueueOpenReport;
  /** Writes the samples of one collection tick in a single transaction. Returns the number written. */
  appendSamples(samples: readonly NewSample[]): number;
  /** Keeps only the newest unsent snapshot of its kind (replace-latest). */
  enqueueSnapshot(snapshot: NewSnapshot): void;
  /**
   * The oldest frozen batch of the stream for this IP, or, when there is none, a new batch built from the
   * oldest pending rows of that IP (same count and size limits, one transaction), or null when nothing is pending.
   */
  nextBatch(stream: BatchStream, options: NextBatchOptions): StoredBatch | null;
  /**
   * The oldest batch of the stream held under an IP OTHER than `options.ip` (the IP the agent holds now): the
   * oldest frozen one, or, when there is none, a new batch built from the oldest pending rows of the oldest other
   * IP (same limits, one transaction), or null when nothing is held. "Oldest" is the persisted creation order
   * (`seq`), never the sample time. A batch keeps the IP it was collected under; nothing is rewritten.
   */
  nextHeldBatch(
    stream: BatchStream,
    options: NextBatchOptions,
  ): StoredBatch | null;
  /** Deletes an acknowledged batch and its rows. Returns false when the batch is unknown. */
  acknowledgeBatch(batchId: string): boolean;
  /** Marks a batch in flight and counts the attempt. The rows stay until the API acknowledges them. */
  beginAttempt(batchId: string): boolean;
  /** Returns a batch to `ready` after a failed attempt, optionally not before `notBefore` (epoch ms). */
  releaseBatch(batchId: string, notBefore?: number | null): boolean;
  /** Deletes a batch the API rejected for good (a recognized 400), and counts it in `rejected_batches_total`. */
  rejectBatch(batchId: string): boolean;
  /**
   * Keeps the queue within its size and age limits: drops the oldest raw samples first (never a batch in
   * flight), records a counted gap with the dropped time range and adds to `dropped_samples_total`. Returns
   * what was dropped, empty when nothing was.
   */
  enforceLimits(options: LimitOptions): DroppedRange[];
  stats(): QueueStats;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  gaps(): GapRecord[];
  /** Closes the database; further calls throw. Safe to call twice. */
  close(): void;
}
