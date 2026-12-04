// The queue schema and its versioned migrations (E5-2, docs/agent/queue-transport-design.md section 4).
// The version lives in `PRAGMA user_version`. A migration is only ever appended, never edited, once released.
// The queue holds validated samples and counters only: no credential, token or header is ever stored.

export interface Migration {
  readonly version: number;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- One validated sample per row. sample_time is epoch milliseconds UTC exactly as collected and is never
-- rewritten. ip is the address detected when the sample was collected. batch_id NULL means pending.
CREATE TABLE samples (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL CHECK (kind IN ('fast', 'slow', 'devices')),
  sample_time INTEGER NOT NULL,
  ip          TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  bytes       INTEGER NOT NULL CHECK (bytes > 0),
  batch_id    TEXT
);
CREATE INDEX samples_pending ON samples (batch_id, seq);
CREATE INDEX samples_time ON samples (sample_time);

-- Top-process and inventory snapshots: replace-latest, so the table stays tiny.
CREATE TABLE snapshots (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL CHECK (kind IN ('top', 'inventory')),
  sample_time INTEGER NOT NULL,
  ip          TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  bytes       INTEGER NOT NULL CHECK (bytes > 0),
  batch_id    TEXT
);
CREATE INDEX snapshots_pending ON snapshots (batch_id, seq);

-- A frozen batch: its rows carry batch_id, so a retry, restart or crash resends the same contents. seq is the
-- agent's local, persisted, increasing batch order (AUTOINCREMENT survives deletes); it is not sent to the API.
CREATE TABLE batches (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id          TEXT    NOT NULL UNIQUE,
  stream            TEXT    NOT NULL CHECK (stream IN ('metrics', 'top', 'inventory')),
  ip                TEXT    NOT NULL,
  state             TEXT    NOT NULL CHECK (state IN ('ready', 'in_flight')),
  item_count        INTEGER NOT NULL CHECK (item_count > 0),
  first_sample_time INTEGER NOT NULL,
  last_sample_time  INTEGER NOT NULL,
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX batches_stream ON batches (stream, ip, seq);

-- Counted gaps. A corruption reset has unknown counts, so those columns are nullable.
CREATE TABLE gaps (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  first_sample_time INTEGER,
  last_sample_time  INTEGER,
  dropped_samples   INTEGER,
  dropped_bytes     INTEGER,
  reason            TEXT    NOT NULL CHECK (reason IN ('size', 'age', 'corrupt')),
  recorded_at       INTEGER NOT NULL
);
`,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce(
  (latest, migration) => Math.max(latest, migration.version),
  0,
);
