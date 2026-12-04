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

export interface QueueStats {
  readonly pendingSamples: number;
  readonly batchCount: number;
  /** Used database pages plus the WAL, the figure the size limit is checked against. */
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
  /** Whether the file mode could be restricted to the owner (POSIX). Windows relies on the directory ACL. */
  readonly permissions: 'restricted' | 'inherited-from-directory';
}

export interface QueueStore {
  readonly report: QueueOpenReport;
  /** Writes the samples of one collection tick in a single transaction. Returns the number written. */
  appendSamples(samples: readonly NewSample[]): number;
  stats(): QueueStats;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  gaps(): GapRecord[];
  /** Closes the database; further calls throw. Safe to call twice. */
  close(): void;
}
