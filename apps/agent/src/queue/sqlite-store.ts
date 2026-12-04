// The `node:sqlite` implementation of the queue store (E5-2, decision P). Only this file and open.ts import
// `node:sqlite`. Synchronous calls are fine here: a write is about 0.06 ms and one process owns the file.
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  GapReason,
  GapRecord,
  NewSample,
  QueueOpenReport,
  QueueStats,
  QueueStore,
} from './store.js';

export const META_DROPPED_SAMPLES = 'dropped_samples_total';
export const META_REJECTED_BATCHES = 'rejected_batches_total';

interface CountRow {
  c: number;
}

export class SqliteQueueStore implements QueueStore {
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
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

  private counter(key: string): number {
    const value = this.getMeta(key);
    const parsed = value === null ? 0 : Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  /** Used pages (not the file size, which only shrinks on vacuum) plus the WAL. */
  private usedBytes(): number {
    const pragma = (name: string): number =>
      Object.values(
        this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>,
      )[0] as number;
    const pages = pragma('page_count') - pragma('freelist_count');
    let wal = 0;
    try {
      wal = statSync(`${this.path}-wal`).size;
    } catch {
      // No WAL file yet.
    }
    return pages * pragma('page_size') + wal;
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
