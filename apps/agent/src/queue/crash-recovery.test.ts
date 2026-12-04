// A real hard kill (E5-10): a child process writes to the queue file with the same schema and settings, creates
// a batch, marks it in flight, starts a transaction it never commits, and is killed without any chance to clean
// up. The next open must find every committed row, the batch ready again with its ORIGINAL batch id, none of the
// uncommitted data, and a healthy file.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BatchBuilder } from '../batching/index.js';
import { MIGRATIONS } from './schema.js';
import { openQueue } from './index.js';

const CHILD = `
import { DatabaseSync } from 'node:sqlite';
const [path, schema] = process.argv.slice(1);
const db = new DatabaseSync(path);
db.exec('PRAGMA auto_vacuum = INCREMENTAL');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA locking_mode = EXCLUSIVE');
db.exec(schema);
db.exec('PRAGMA user_version = 1');
const insert = db.prepare('INSERT INTO samples (kind, sample_time, ip, body, bytes) VALUES (?, ?, ?, ?, ?)');
for (let i = 0; i < 50; i += 1) {
  const body = JSON.stringify({ sample_time: new Date(1796378400000 + i * 2000).toISOString(), cpu_pct: 1 });
  db.exec('BEGIN IMMEDIATE'); insert.run('fast', 1796378400000 + i * 2000, '10.0.0.11', body, body.length); db.exec('COMMIT');
}
db.exec('BEGIN IMMEDIATE');
db.prepare("UPDATE samples SET batch_id = 'b-crash' WHERE seq <= 20").run();
db.prepare("INSERT INTO batches (batch_id, stream, ip, state, item_count, first_sample_time, last_sample_time, attempts, created_at) VALUES ('b-crash', 'metrics', '10.0.0.11', 'in_flight', 20, 1796378400000, 1796378438000, 1, 1)").run();
db.exec('COMMIT');
// An open transaction that is never committed: it must vanish.
db.exec('BEGIN IMMEDIATE');
for (let i = 0; i < 500; i += 1) insert.run('fast', 1, '10.0.0.11', '{"uncommitted":true}', 20);
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smd-crash-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runAndKill(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--disable-warning=ExperimentalWarning',
        '-e',
        CHILD,
        join(dir, 'queue.db'),
        (MIGRATIONS[0] as { sql: string }).sql,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('READY')) {
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== null && code !== 0 && !String(stderr).includes('READY'))
        reject(new Error(`child exited early: ${stderr}`));
    });
  });
}

describe('after a hard kill (AC: crash recovery)', () => {
  it('keeps committed data, drops the uncommitted, and resends the in-flight batch with its original id', async () => {
    await runAndKill();
    const store = openQueue({ dir });
    try {
      expect(store.report).toMatchObject({
        recoveredFromCorruption: false,
        recoveredInFlightBatches: 1,
        schemaVersion: 1,
      });
      expect(store.stats().pendingSamples).toBe(30);
      expect(store.stats().batchCount).toBe(1);
      const batch = new BatchBuilder(store).next('metrics', '10.0.0.11');
      expect(batch).toMatchObject({
        batchId: 'b-crash',
        state: 'ready',
        attempts: 1,
      });
      expect(batch?.items).toHaveLength(20);
      // None of the 500 uncommitted rows survived.
      store.acknowledgeBatch('b-crash');
      const times = [];
      const builder = new BatchBuilder(store);
      for (;;) {
        const next = builder.next('metrics', '10.0.0.11');
        if (next === null) break;
        times.push(...next.items.map((item) => item.sampleTime));
        store.acknowledgeBatch(next.batchId);
      }
      expect(times).toHaveLength(30);
      expect(times.every((time) => time > 1_796_000_000_000)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('opens the same file again and again without losing or inventing anything', async () => {
    await runAndKill();
    for (let round = 0; round < 3; round += 1) {
      const store = openQueue({ dir });
      expect(store.stats().pendingSamples).toBe(30);
      expect(store.report.recoveredFromCorruption).toBe(false);
      store.close();
    }
  });
});
