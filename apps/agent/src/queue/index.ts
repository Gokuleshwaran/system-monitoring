// The durable queue (E5). Collector code must never import this module; the assembler's sink and the delivery
// code (later E5 stories) depend on the `QueueStore` interface only.
export {
  QUEUE_FILE_NAME,
  QueueLockedError,
  QueueSchemaTooNewError,
  openQueue,
} from './open.js';
export type { OpenQueueOptions } from './open.js';
export { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';
export type {
  GapReason,
  GapRecord,
  NewSample,
  QueueOpenReport,
  QueueStats,
  QueueStore,
  SampleKind,
} from './store.js';
