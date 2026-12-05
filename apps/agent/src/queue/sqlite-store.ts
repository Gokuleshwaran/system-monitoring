// The `node:sqlite` implementation of the queue store (E5-2, decision P). Only this file and open.ts import
// `node:sqlite`. Synchronous calls are fine here: a write is about 0.06 ms and one process owns the file.
import type { DatabaseSync } from 'node:sqlite';
import type {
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
  StoredBatch,
} from './store.js';

export const META_DROPPED_SAMPLES = 'dropped_samples_total';
export const META_REJECTED_BATCHES = 'rejected_batches_total';

interface CountRow {
  c: number;
}

interface BatchRow {
  seq: number;
  batch_id: string;
  stream: BatchStream;
  ip: string;
  state: 'ready' | 'in_flight';
  item_count: number;
  first_sample_time: number;
  last_sample_time: number;
  attempts: number;
  created_at: number;
}

interface PendingRow {
  seq: number;
  bytes: number;
  sample_time: number;
}

/** Per-row cost beyond the body: the row header, its index entries and page slack (measured, rounded up). */
const ROW_OVERHEAD_BYTES = 64;
/** Drops of the same reason within this window extend one gap record instead of adding thousands. */
const GAP_MERGE_WINDOW_MS = 60_000;

class RangeTally {
  samples = 0;
  bytes = 0;
  first = Number.POSITIVE_INFINITY;
  last = Number.NEGATIVE_INFINITY;

  constructor(private readonly reason: 'size' | 'age') {}

  add(samples: number, bytes: number, time: number): void {
    this.samples += samples;
    this.bytes += bytes;
    this.first = Math.min(this.first, time);
    this.last = Math.max(this.last, time);
  }

  result(): DroppedRange | null {
    return this.samples === 0
      ? null
      : {
          reason: this.reason,
          samples: this.samples,
          bytes: this.bytes,
          firstSampleTime: this.first,
          lastSampleTime: this.last,
        };
  }
}

/** Streams read from `samples` (metrics) or `snapshots` (top, inventory, filtered by kind). */
function source(stream: BatchStream): { table: string; kind: string | null } {
  return stream === 'metrics'
    ? { table: 'samples', kind: null }
    : { table: 'snapshots', kind: stream };
}

export class SqliteQueueStore implements QueueStore {
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    // Kept for diagnostics and future use; the file is addressed through the open handle.
    readonly path: string,
    readonly report: QueueOpenReport,
  ) {}

  appendSamples(samples: readonly NewSample[]): number {
    this.assertOpen();
    if (samples.length === 0) return 0;
    // Serialize before the transaction opens so a bad body cannot leave a half-written tick.
    const rows = samples.map((sample) => {
      const body = JSON.stringify(sample.body);
      if (typeof body !== 'string') {
        throw new TypeError('A queued sample must be JSON serializable');
      }
      if (!Number.isFinite(sample.sampleTime)) {
        throw new RangeError('sampleTime must be a finite epoch milliseconds');
      }
      return { sample, body, bytes: Buffer.byteLength(body) };
    });
    const insert = this.db.prepare(
      'INSERT INTO samples (kind, sample_time, ip, body, bytes) VALUES (?, ?, ?, ?, ?)',
    );
    this.transaction(() => {
      for (const { sample, body, bytes } of rows) {
        insert.run(sample.kind, sample.sampleTime, sample.ip, body, bytes);
      }
    });
    return rows.length;
  }

  enqueueSnapshot(snapshot: NewSnapshot): void {
    this.assertOpen();
    const body = JSON.stringify(snapshot.body);
    if (typeof body !== 'string') {
      throw new TypeError('A queued snapshot must be JSON serializable');
    }
    if (!Number.isFinite(snapshot.sampleTime)) {
      throw new RangeError('sampleTime must be a finite epoch milliseconds');
    }
    this.transaction(() => {
      // Replace-latest: unsent snapshots of this kind are superseded. A frozen batch is never touched.
      this.db
        .prepare('DELETE FROM snapshots WHERE kind = ? AND batch_id IS NULL')
        .run(snapshot.kind);
      this.db
        .prepare(
          'INSERT INTO snapshots (kind, sample_time, ip, body, bytes) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          snapshot.kind,
          snapshot.sampleTime,
          snapshot.ip,
          body,
          Buffer.byteLength(body),
        );
    });
  }

  nextBatch(
    stream: BatchStream,
    options: NextBatchOptions,
  ): StoredBatch | null {
    this.assertOpen();
    const existing = this.db
      .prepare(
        'SELECT * FROM batches WHERE stream = ? AND ip = ? ORDER BY seq LIMIT 1',
      )
      .get(stream, options.ip) as unknown as BatchRow | undefined;
    if (existing !== undefined) return this.loadBatch(existing);
    return this.buildBatch(stream, options);
  }

  nextHeldBatch(
    stream: BatchStream,
    options: NextBatchOptions,
  ): StoredBatch | null {
    this.assertOpen();
    const frozen = this.db
      .prepare(
        'SELECT * FROM batches WHERE stream = ? AND ip <> ? ORDER BY seq LIMIT 1',
      )
      .get(stream, options.ip) as unknown as BatchRow | undefined;
    if (frozen !== undefined) return this.loadBatch(frozen);

    // No frozen batch is held: freeze the oldest pending rows of the oldest other IP (never mixing IPs).
    const { table, kind } = source(stream);
    const oldest = this.db
      .prepare(
        `SELECT ip FROM ${table} WHERE batch_id IS NULL AND ip <> ?${
          kind === null ? '' : ' AND kind = ?'
        } ORDER BY seq LIMIT 1`,
      )
      .get(...[options.ip, ...(kind === null ? [] : [kind])]) as unknown as
      { ip: string } | undefined;
    if (oldest === undefined) return null;
    return this.buildBatch(stream, { ...options, ip: oldest.ip });
  }

  acknowledgeBatch(batchId: string): boolean {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT stream FROM batches WHERE batch_id = ?')
      .get(batchId) as unknown as { stream: BatchStream } | undefined;
    if (row === undefined) return false;
    this.transaction(() => {
      this.db
        .prepare(`DELETE FROM ${source(row.stream).table} WHERE batch_id = ?`)
        .run(batchId);
      this.db.prepare('DELETE FROM batches WHERE batch_id = ?').run(batchId);
    });
    return true;
  }

  beginAttempt(batchId: string): boolean {
    this.assertOpen();
    const result = this.db
      .prepare(
        "UPDATE batches SET state = 'in_flight', attempts = attempts + 1, next_attempt_at = NULL WHERE batch_id = ?",
      )
      .run(batchId);
    return Number(result.changes) > 0;
  }

  releaseBatch(batchId: string, notBefore: number | null = null): boolean {
    this.assertOpen();
    const result = this.db
      .prepare(
        "UPDATE batches SET state = 'ready', next_attempt_at = ? WHERE batch_id = ?",
      )
      .run(notBefore, batchId);
    return Number(result.changes) > 0;
  }

  rejectBatch(batchId: string): boolean {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT stream FROM batches WHERE batch_id = ?')
      .get(batchId) as unknown as { stream: BatchStream } | undefined;
    if (row === undefined) return false;
    this.transaction(() => {
      this.db
        .prepare(`DELETE FROM ${source(row.stream).table} WHERE batch_id = ?`)
        .run(batchId);
      this.db.prepare('DELETE FROM batches WHERE batch_id = ?').run(batchId);
      this.setMeta(
        META_REJECTED_BATCHES,
        String(this.counter(META_REJECTED_BATCHES) + 1),
      );
    });
    return true;
  }

  enforceLimits(options: LimitOptions): DroppedRange[] {
    this.assertOpen();
    const dropped: DroppedRange[] = [];
    const age = this.dropOlderThan(options.now - options.maxAgeMs);
    if (age !== null) dropped.push(age);
    const size = this.dropToSize(options.maxBytes);
    if (size !== null) dropped.push(size);
    if (dropped.length > 0) {
      this.transaction(() => {
        for (const range of dropped) this.recordGap(range, options.now);
        const samples = dropped.reduce((sum, range) => sum + range.samples, 0);
        this.setMeta(
          META_DROPPED_SAMPLES,
          String(this.counter(META_DROPPED_SAMPLES) + samples),
        );
      });
      // Give the freed pages back to the file system, and the WAL back to its limit.
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.db.exec('PRAGMA incremental_vacuum');
    }
    return dropped;
  }

  stats(): QueueStats {
    this.assertOpen();
    const count = (sql: string): number =>
      (this.db.prepare(sql).get() as unknown as CountRow).c;
    const oldest = this.db
      .prepare('SELECT MIN(sample_time) AS t FROM samples')
      .get() as unknown as { t: number | null };
    return {
      pendingSamples: count(
        'SELECT COUNT(*) AS c FROM samples WHERE batch_id IS NULL',
      ),
      batchCount: count('SELECT COUNT(*) AS c FROM batches'),
      sizeBytes: this.usedBytes(),
      oldestSampleTime: oldest.t,
      droppedSamplesTotal: this.counter(META_DROPPED_SAMPLES),
      rejectedBatchesTotal: this.counter(META_REJECTED_BATCHES),
    };
  }

  getMeta(key: string): string | null {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as unknown as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.assertOpen();
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  gaps(): GapRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM gaps ORDER BY id')
      .all() as unknown as Array<{
      id: number;
      first_sample_time: number | null;
      last_sample_time: number | null;
      dropped_samples: number | null;
      dropped_bytes: number | null;
      reason: GapReason;
      recorded_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      firstSampleTime: row.first_sample_time,
      lastSampleTime: row.last_sample_time,
      droppedSamples: row.dropped_samples,
      droppedBytes: row.dropped_bytes,
      reason: row.reason,
      recordedAt: row.recorded_at,
    }));
  }

  /** Records a gap whose size is unknown (a corruption reset). Used by open.ts. */
  recordUnknownGap(reason: GapReason, recordedAt: number): void {
    this.db
      .prepare('INSERT INTO gaps (reason, recorded_at) VALUES (?, ?)')
      .run(reason, recordedAt);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Deletes samples and whole `ready` batches whose newest sample is older than the cutoff. */
  private dropOlderThan(cutoff: number): DroppedRange | null {
    const range = new RangeTally('age');
    this.transaction(() => {
      this.tallyAndDelete(
        range,
        'SELECT seq, bytes, sample_time FROM samples WHERE batch_id IS NULL AND sample_time < ? ORDER BY seq',
        [cutoff],
      );
      const stale = this.db
        .prepare(
          "SELECT batch_id FROM batches WHERE stream = 'metrics' AND state = 'ready' AND last_sample_time < ?",
        )
        .all(cutoff) as unknown as Array<{ batch_id: string }>;
      for (const { batch_id: id } of stale) this.dropBatchRows(range, id);
      // Stale unsent snapshots are not a gap in the history; they are just replaced or aged out.
      this.db
        .prepare(
          'DELETE FROM snapshots WHERE batch_id IS NULL AND sample_time < ?',
        )
        .run(cutoff);
    });
    return range.result();
  }

  /**
   * Deletes the oldest data first until 90% of the limit is used: pending samples and batches that are not in
   * flight compete by age (a batch that failed a few times is older than everything queued after it). A batch
   * in flight is never touched.
   */
  private dropToSize(maxBytes: number): DroppedRange | null {
    if (this.usedBytes() <= maxBytes) return null;
    const target = Math.floor(maxBytes * 0.9);
    const range = new RangeTally('size');
    for (let pass = 0; pass < 400; pass += 1) {
      const used = this.usedBytes();
      if (used <= target) break;
      const need = used - target;
      let removed = 0;
      this.transaction(() => {
        const pendingFirst = (
          this.db
            .prepare('SELECT MIN(seq) AS s FROM samples WHERE batch_id IS NULL')
            .get() as unknown as { s: number | null }
        ).s;
        const readyFirst = this.db
          .prepare(
            `SELECT b.batch_id AS batch_id,
                    (SELECT MIN(seq) FROM samples WHERE batch_id = b.batch_id) AS first_seq
               FROM batches b
              WHERE b.stream = 'metrics' AND b.state = 'ready'
              ORDER BY first_seq LIMIT 1`,
          )
          .get() as unknown as
          { batch_id: string; first_seq: number | null } | undefined;
        const readyIsOlder =
          readyFirst !== undefined &&
          (pendingFirst === null ||
            (readyFirst.first_seq ?? Number.POSITIVE_INFINITY) < pendingFirst);
        if (readyIsOlder && readyFirst !== undefined) {
          this.dropBatchRows(range, readyFirst.batch_id);
          removed = 1;
          return;
        }
        if (pendingFirst === null) return;
        const average = (
          this.db
            .prepare(
              'SELECT AVG(bytes) AS a FROM samples WHERE batch_id IS NULL',
            )
            .get() as unknown as { a: number }
        ).a;
        // Take half of the rows the need suggests, so the estimate's error cannot overshoot the target;
        // the next pass measures again. The need halves each pass, so this ends in a few passes.
        const rows = Math.max(
          1,
          Math.floor(Math.ceil(need / (average + ROW_OVERHEAD_BYTES)) / 2),
        );
        const chosen = this.db
          .prepare(
            'SELECT seq, bytes, sample_time FROM samples WHERE batch_id IS NULL ORDER BY seq LIMIT ?',
          )
          .all(rows) as unknown as PendingRow[];
        this.deleteRows(range, chosen);
        removed = chosen.length;
      });
      if (removed === 0) break; // nothing droppable (only batches in flight remain)
    }
    return range.result();
  }

  private tallyAndDelete(
    range: RangeTally,
    sql: string,
    params: Array<number | string>,
  ): void {
    const rows = this.db.prepare(sql).all(...params) as unknown as PendingRow[];
    if (rows.length > 0) this.deleteRows(range, rows);
  }

  private deleteRows(range: RangeTally, rows: readonly PendingRow[]): void {
    const remove = this.db.prepare('DELETE FROM samples WHERE seq = ?');
    for (const row of rows) {
      remove.run(row.seq);
      range.add(1, row.bytes, row.sample_time);
    }
  }

  private dropBatchRows(range: RangeTally, batchId: string): void {
    const rows = this.db
      .prepare('SELECT seq, bytes, sample_time FROM samples WHERE batch_id = ?')
      .all(batchId) as unknown as PendingRow[];
    this.deleteRows(range, rows);
    this.db.prepare('DELETE FROM batches WHERE batch_id = ?').run(batchId);
  }

  /** Extends the last gap when it has the same reason and is recent, so a long outage is one record. */
  private recordGap(range: DroppedRange, now: number): void {
    const last = this.db
      .prepare('SELECT * FROM gaps ORDER BY id DESC LIMIT 1')
      .get() as unknown as
      | {
          id: number;
          first_sample_time: number | null;
          last_sample_time: number | null;
          dropped_samples: number | null;
          dropped_bytes: number | null;
          reason: GapReason;
          recorded_at: number;
        }
      | undefined;
    if (
      last !== undefined &&
      last.reason === range.reason &&
      last.dropped_samples !== null &&
      now - last.recorded_at <= GAP_MERGE_WINDOW_MS
    ) {
      this.db
        .prepare(
          'UPDATE gaps SET first_sample_time = ?, last_sample_time = ?, dropped_samples = ?, dropped_bytes = ?, recorded_at = ? WHERE id = ?',
        )
        .run(
          Math.min(
            last.first_sample_time ?? range.firstSampleTime,
            range.firstSampleTime,
          ),
          Math.max(
            last.last_sample_time ?? range.lastSampleTime,
            range.lastSampleTime,
          ),
          last.dropped_samples + range.samples,
          (last.dropped_bytes ?? 0) + range.bytes,
          now,
          last.id,
        );
      return;
    }
    this.db
      .prepare(
        'INSERT INTO gaps (first_sample_time, last_sample_time, dropped_samples, dropped_bytes, reason, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        range.firstSampleTime,
        range.lastSampleTime,
        range.samples,
        range.bytes,
        range.reason,
        now,
      );
  }

  private buildBatch(
    stream: BatchStream,
    options: NextBatchOptions,
  ): StoredBatch | null {
    const { table, kind } = source(stream);
    const candidates = this.db
      .prepare(
        `SELECT seq, bytes, sample_time FROM ${table} WHERE batch_id IS NULL AND ip = ?${
          kind === null ? '' : ' AND kind = ?'
        } ORDER BY seq LIMIT ?`,
      )
      .all(
        ...[
          options.ip,
          ...(kind === null ? [] : [kind]),
          options.limits.maxItems,
        ],
      ) as unknown as PendingRow[];
    // Split by size: stop before the body budget is exceeded, but always take the first row so that an
    // unusually large single row still leaves the queue (the API answers it with a non-retryable 400).
    const chosen: PendingRow[] = [];
    let total = 0;
    for (const row of candidates) {
      const cost = row.bytes + 1;
      if (chosen.length > 0 && total + cost > options.limits.maxBodyBytes)
        break;
      chosen.push(row);
      total += cost;
    }
    if (chosen.length === 0) return null;

    const batchId = options.newId();
    const times = chosen.map((row) => row.sample_time);
    let created: BatchRow | undefined;
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO batches (batch_id, stream, ip, state, item_count, first_sample_time, last_sample_time, created_at)
           VALUES (?, ?, ?, 'ready', ?, ?, ?, ?)`,
        )
        .run(
          batchId,
          stream,
          options.ip,
          chosen.length,
          Math.min(...times),
          Math.max(...times),
          options.now,
        );
      const marks = chosen.map(() => '?').join(', ');
      this.db
        .prepare(`UPDATE ${table} SET batch_id = ? WHERE seq IN (${marks})`)
        .run(batchId, ...chosen.map((row) => row.seq));
      created = this.db
        .prepare('SELECT * FROM batches WHERE batch_id = ?')
        .get(batchId) as unknown as BatchRow;
    });
    return this.loadBatch(created as BatchRow);
  }

  private loadBatch(row: BatchRow): StoredBatch {
    const { table } = source(row.stream);
    const items = (
      this.db
        .prepare(
          `SELECT kind, sample_time, body FROM ${table} WHERE batch_id = ? ORDER BY seq`,
        )
        .all(row.batch_id) as unknown as Array<{
        kind: 'fast' | 'slow' | 'devices' | 'top' | 'inventory';
        sample_time: number;
        body: string;
      }>
    ).map((item) => ({
      kind: item.kind,
      sampleTime: item.sample_time,
      body: JSON.parse(item.body) as unknown,
    }));
    return {
      batchId: row.batch_id,
      stream: row.stream,
      ip: row.ip,
      state: row.state,
      attempts: row.attempts,
      firstSampleTime: row.first_sample_time,
      lastSampleTime: row.last_sample_time,
      createdAt: row.created_at,
      seq: row.seq,
      items,
    };
  }

  private counter(key: string): number {
    const value = this.getMeta(key);
    const parsed = value === null ? 0 : Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  /**
   * The logical size: used pages (page count minus free pages) times the page size. Not the file size, which
   * only shrinks on vacuum, and not the WAL, whose pages are already part of the page count and which SQLite
   * keeps near `journal_size_limit` (a few MB) by checkpointing.
   */
  private usedBytes(): number {
    const pragma = (name: string): number =>
      Object.values(
        this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>,
      )[0] as number;
    return (
      (pragma('page_count') - pragma('freelist_count')) * pragma('page_size')
    );
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The queue store is closed');
  }
}
