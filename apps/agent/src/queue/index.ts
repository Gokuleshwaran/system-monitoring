// The durable queue (E5). Collector code must never import this module; the assembler's sink and the delivery
// code (later E5 stories) depend on the `QueueStore` interface only.
export {
  QUEUE_FILE_NAME,
  QueueLockedError,
  QueueSchemaTooNewError,
  openQueue,
} from './open.js';
export type { OpenQueueOptions } from './open.js';
export { createQueueGuard } from './guard.js';
export type { QueueGuardDeps } from './guard.js';
export { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';
export type {
  BatchItem,
  BatchLimits,
  BatchStream,
  DroppedRange,
  GapReason,
  GapRecord,
  LimitOptions,
  NewSample,
  NewSnapshot,
  NextBatchOptions,
  QueueOpenReport,
  QueueStats,
  QueueStore,
  SampleKind,
  SnapshotKind,
  StoredBatch,
} from './store.js';
