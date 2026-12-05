import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CREDENTIAL_KEY } from '../security/secrets.js';
import {
  LATEST_SCHEMA_VERSION,
  QUEUE_FILE_NAME,
  QueueLockedError,
  QueueSchemaTooNewError,
  openQueue,
} from './index.js';
import type { NewSample, QueueStore } from './index.js';

let dir: string;
const open: QueueStore[] = [];
const track = (store: QueueStore): QueueStore => {
  open.push(store);
  return store;
};
const queuePath = (): string => join(dir, QUEUE_FILE_NAME);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smd-queue-'));
});

afterEach(() => {
  for (const store of open.splice(0)) store.close();
  rmSync(dir, { recursive: true, force: true });
});

const fast = (sampleTime: number, ip = '10.0.0.11'): NewSample => ({
  kind: 'fast',
  sampleTime,
  ip,
  body: { sample_time: new Date(sampleTime).toISOString(), cpu_pct: 12.5 },
});

/** Reads the file with a separate handle, the way a later start would see it. */
function inspect<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(queuePath(), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('a new queue (AC: versioned schema, WAL)', () => {
  it('creates the schema at the latest version in WAL mode with incremental vacuum', () => {
    const store = track(openQueue({ dir }));
    expect(store.report).toMatchObject({
      schemaVersion: LATEST_SCHEMA_VERSION,
      migratedFrom: 0,
      recoveredFromCorruption: false,
      corruptFileName: null,
    });
    store.close();
    inspect((db) => {
      const one = (sql: string): Record<string, unknown> =>
        db.prepare(sql).get() as Record<string, unknown>;
      expect(one('PRAGMA user_version').user_version).toBe(
        LATEST_SCHEMA_VERSION,
      );
      expect(one('PRAGMA journal_mode').journal_mode).toBe('wal');
      expect(one('PRAGMA auto_vacuum').auto_vacuum).toBe(2);
      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      )
        .map((row) => row.name)
        .filter((name) => !name.startsWith('sqlite_'))
        .sort();
      expect(tables).toEqual([
        'batches',
        'gaps',
        'meta',
        'samples',
        'snapshots',
      ]);
    });
  });

  it('does not migrate again when reopened', () => {
    openQueue({ dir }).close();
    const again = track(openQueue({ dir }));
    expect(again.report.migratedFrom).toBe(LATEST_SCHEMA_VERSION);
  });

  it('refuses a file from a newer agent and leaves it untouched', () => {
    openQueue({ dir }).close();
    const raw = new DatabaseSync(queuePath());
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    expect(() => openQueue({ dir })).toThrow(QueueSchemaTooNewError);
    expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(
      false,
    );
    expect(inspect((db) => db.prepare('PRAGMA user_version').get())).toEqual({
      user_version: 99,
    });
  });

  it('stores no credential-like column anywhere', () => {
    openQueue({ dir }).close();
    inspect((db) => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      for (const { name } of tables) {
        const columns = db
          .prepare(`PRAGMA table_info(${name})`)
          .all() as Array<{ name: string }>;
        for (const column of columns) {
          expect(
            CREDENTIAL_KEY.test(column.name),
            `${name}.${column.name}`,
          ).toBe(false);
        }
      }
    });
  });
});

describe('entries (AC: payload, sequence, collection-time IP, created time)', () => {
  it('writes a tick in order and keeps sample time and IP exactly', () => {
    const store = track(openQueue({ dir }));
    const t0 = Date.parse('2026-12-04T10:00:00.002Z');
    expect(
      store.appendSamples([
        fast(t0),
        fast(t0 + 2000),
        fast(t0 + 4000, '10.0.0.12'),
      ]),
    ).toBe(3);
    store.close();
    const rows = inspect(
      (db) =>
        db
          .prepare(
            'SELECT seq, kind, sample_time, ip, body, bytes, batch_id FROM samples ORDER BY seq',
          )
          .all() as unknown as Array<{
          seq: number;
          kind: string;
          sample_time: number;
          ip: string;
          body: string;
          bytes: number;
          batch_id: string | null;
        }>,
    );
    expect(rows.map((row) => row.sample_time)).toEqual([
      t0,
      t0 + 2000,
      t0 + 4000,
    ]);
    expect(rows.map((row) => row.ip)).toEqual([
      '10.0.0.11',
      '10.0.0.11',
      '10.0.0.12',
    ]);
    expect(rows[0]?.seq).toBeLessThan(rows[1]?.seq ?? 0);
    expect(rows.every((row) => row.batch_id === null)).toBe(true);
    expect(JSON.parse(rows[0]?.body ?? '')).toEqual({
      sample_time: '2026-12-04T10:00:00.002Z',
      cpu_pct: 12.5,
    });
    expect(rows[0]?.bytes).toBe(Buffer.byteLength(rows[0]?.body ?? ''));
  });

  it('survives a restart', () => {
    const first = openQueue({ dir });
    first.appendSamples([fast(1000), fast(3000)]);
    first.setMeta('verified_ip', '10.0.0.11');
    first.close();
    const second = track(openQueue({ dir }));
    expect(second.stats().pendingSamples).toBe(2);
    expect(second.stats().oldestSampleTime).toBe(1000);
    expect(second.getMeta('verified_ip')).toBe('10.0.0.11');
    expect(second.getMeta('missing')).toBeNull();
  });

  it('reports stats for the heartbeat queue object', () => {
    const store = track(openQueue({ dir }));
    expect(store.stats()).toMatchObject({
      pendingSamples: 0,
      batchCount: 0,
      oldestSampleTime: null,
      droppedSamplesTotal: 0,
      rejectedBatchesTotal: 0,
    });
    store.appendSamples([fast(5000), fast(1000)]);
    const stats = store.stats();
    expect(stats.pendingSamples).toBe(2);
    expect(stats.oldestSampleTime).toBe(1000);
    expect(stats.sizeBytes).toBeGreaterThan(0);
    store.setMeta('dropped_samples_total', '42');
    expect(store.stats().droppedSamplesTotal).toBe(42);
  });

  it('writes a whole tick or nothing', () => {
    const store = track(openQueue({ dir }));
    const bad = { ...fast(2000), kind: 'bogus' } as unknown as NewSample;
    expect(() => store.appendSamples([fast(1000), bad])).toThrow();
    expect(store.stats().pendingSamples).toBe(0);
    expect(store.appendSamples([fast(1000)])).toBe(1);
  });

  it('rejects a body that is not JSON or a time that is not finite, before writing', () => {
    const store = track(openQueue({ dir }));
    expect(() =>
      store.appendSamples([{ ...fast(1000), body: undefined }]),
    ).toThrow(TypeError);
    expect(() => store.appendSamples([fast(Number.NaN)])).toThrow(RangeError);
    expect(store.stats().pendingSamples).toBe(0);
  });

  it('throws after close and allows closing twice', () => {
    const store = openQueue({ dir });
    store.close();
    store.close();
    expect(() => store.stats()).toThrow(/closed/);
  });
});

describe('a single owner (AC: exclusive file)', () => {
  it('refuses a second agent on the same queue directory', () => {
    const first = track(openQueue({ dir }));
    expect(() => openQueue({ dir })).toThrow(QueueLockedError);
    first.appendSamples([fast(1000)]);
    first.close();
    const after = track(openQueue({ dir }));
    expect(after.stats().pendingSamples).toBe(1);
  });
});

describe('integrity check and corruption recovery (AC)', () => {
  it('moves a file that is not a database aside and starts a new queue with a corrupt gap', () => {
    writeFileSync(queuePath(), 'this is not a database at all. '.repeat(400));
    const now = new Date('2026-12-04T10:00:00.000Z');
    const store = track(openQueue({ dir, now: () => now }));
    expect(store.report.recoveredFromCorruption).toBe(true);
    expect(store.report.corruptFileName).toBe(
      `${QUEUE_FILE_NAME}.corrupt-20261204T100000Z`,
    );
    expect(
      readFileSync(join(dir, store.report.corruptFileName ?? '')).length,
    ).toBeGreaterThan(0);
    expect(store.gaps()).toEqual([
      {
        id: 1,
        firstSampleTime: null,
        lastSampleTime: null,
        droppedSamples: null,
        droppedBytes: null,
        reason: 'corrupt',
        recordedAt: now.getTime(),
      },
    ]);
    expect(store.appendSamples([fast(1000)])).toBe(1);
  });

  it('detects damage inside a real database', () => {
    const first = openQueue({ dir });
    first.appendSamples(
      Array.from({ length: 600 }, (_, index) => fast(1000 + index * 2000)),
    );
    first.close();
    const bytes = readFileSync(queuePath());
    expect(bytes.length).toBeGreaterThan(16384);
    // Overwrite two table pages with noise; the header stays valid, so only the integrity check can notice.
    for (let at = 4096 * 2; at < 4096 * 4; at += 1) bytes[at] = 0xff;
    writeFileSync(queuePath(), bytes);
    const store = track(openQueue({ dir }));
    expect(store.report.recoveredFromCorruption).toBe(true);
    expect(store.stats().pendingSamples).toBe(0);
    expect(store.gaps().map((gap) => gap.reason)).toEqual(['corrupt']);
  });

  it('keeps only the newest three corrupt files', () => {
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(queuePath(), `garbage ${index} `.repeat(500));
      openQueue({
        dir,
        now: () => new Date(Date.UTC(2026, 11, 4, 10, index, 0)),
      }).close();
    }
    const corrupt = readdirSync(dir)
      .filter((name) => name.includes('.corrupt-'))
      .sort();
    expect(corrupt).toEqual([
      `${QUEUE_FILE_NAME}.corrupt-20261204T100200Z`,
      `${QUEUE_FILE_NAME}.corrupt-20261204T100300Z`,
      `${QUEUE_FILE_NAME}.corrupt-20261204T100400Z`,
    ]);
  });
});

describe.skipIf(process.platform === 'win32')(
  'file permissions on POSIX (AC)',
  () => {
    it('restricts the directory to the owner and every database file to 0600', () => {
      const nested = join(dir, 'agent', 'queue');
      const store = track(openQueue({ dir: nested }));
      store.appendSamples([fast(1000)]);
      expect(store.report.permissions).toBe('restricted');
      expect(statSync(nested).mode & 0o777).toBe(0o700);
      for (const name of readdirSync(nested)) {
        expect(statSync(join(nested, name)).mode & 0o777, name).toBe(0o600);
      }
    });
  },
);

describe.runIf(process.platform === 'win32')('permissions on Windows', () => {
  it('reports that the directory ACL set by the installer applies', () => {
    const store = track(openQueue({ dir }));
    expect(store.report.permissions).toBe('inherited-from-directory');
  });
});

describe('held batches of other IPs (nextHeldBatch, E7-15)', () => {
  const limits = { maxItems: 500, maxBodyBytes: 900_000 };
  const options = (ip: string, now = 1_000) => ({
    ip,
    limits,
    newId: (() => {
      let n = 0;
      return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    })(),
    now,
  });

  it('returns nothing when everything queued belongs to the current IP', () => {
    const store = track(openQueue({ dir }));
    store.appendSamples([fast(1000), fast(2000)]);
    expect(store.nextHeldBatch('metrics', options('10.0.0.11'))).toBeNull();
    expect(store.stats().batchCount).toBe(0);
  });

  it('freezes the oldest other IP into a batch that keeps its own IP and never mixes IPs', () => {
    const store = track(openQueue({ dir }));
    store.appendSamples([
      fast(1000, '10.0.0.7'),
      fast(2000, '10.0.0.8'),
      fast(3000, '10.0.0.7'),
      fast(4000, '10.0.0.11'),
    ]);
    const held = store.nextHeldBatch('metrics', options('10.0.0.11'));
    expect(held?.ip).toBe('10.0.0.7');
    expect(held?.items.map((item) => item.sampleTime)).toEqual([1000, 3000]);
    // The current IP's row was not touched.
    expect(store.stats().pendingSamples).toBe(2);
  });

  it('returns the same frozen batch again until it is settled (same id, same items)', () => {
    const store = track(openQueue({ dir }));
    store.appendSamples([fast(1000, '10.0.0.7')]);
    const a = store.nextHeldBatch('metrics', options('10.0.0.11'));
    const b = store.nextHeldBatch('metrics', options('10.0.0.11', 9_999));
    expect(b?.batchId).toBe(a?.batchId);
    expect(b?.items).toEqual(a?.items);
  });

  it('takes the older frozen batch first, then the next IP', () => {
    const store = track(openQueue({ dir }));
    store.appendSamples([fast(1000, '10.0.0.8')]);
    const first = store.nextHeldBatch('metrics', options('10.0.0.11'));
    store.appendSamples([fast(2000, '10.0.0.7')]);
    // 10.0.0.8 was frozen first, so it stays first even though 10.0.0.7 sorts lower.
    expect(store.nextHeldBatch('metrics', options('10.0.0.11'))?.batchId).toBe(
      first?.batchId,
    );
    store.acknowledgeBatch(first?.batchId as string);
    expect(store.nextHeldBatch('metrics', options('10.0.0.11'))?.ip).toBe(
      '10.0.0.7',
    );
  });

  it('survives a restart: a frozen held batch is still there with the same id', () => {
    const first = openQueue({ dir });
    first.appendSamples([fast(1000, '10.0.0.7')]);
    const before = first.nextHeldBatch('metrics', options('10.0.0.11'));
    first.close();
    const second = track(openQueue({ dir }));
    expect(second.nextHeldBatch('metrics', options('10.0.0.11'))?.batchId).toBe(
      before?.batchId,
    );
  });

  it('holds the streams apart: a held top snapshot is not returned for metrics', () => {
    const store = track(openQueue({ dir }));
    store.enqueueSnapshot({
      kind: 'top',
      sampleTime: 1000,
      ip: '10.0.0.7',
      body: { sample_time: new Date(1000).toISOString() },
    });
    expect(store.nextHeldBatch('metrics', options('10.0.0.11'))).toBeNull();
    expect(store.nextHeldBatch('top', options('10.0.0.11'))?.ip).toBe(
      '10.0.0.7',
    );
  });
});
