// Opening the queue (E5-2): directory and file permissions, WAL, single-process lock, integrity check, schema
// migration and recovery from a corrupt file (docs/agent/queue-transport-design.md sections 4 and 5).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';
import { SqliteQueueStore } from './sqlite-store.js';
import type { QueueOpenReport } from './store.js';

export const QUEUE_FILE_NAME = 'queue.db';
const KEEP_CORRUPT_FILES = 3;
const WAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

// SQLite result codes (https://www.sqlite.org/rescode.html).
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** Another process holds the queue file: a second agent was started with the same queue directory. */
export class QueueLockedError extends Error {
  constructor() {
    super(
      'The queue file is in use by another process. Only one agent may use a queue directory.',
    );
    this.name = 'QueueLockedError';
  }
}

/** The file was written by a newer agent. It is not corrupt, so it is never reset: upgrade the agent instead. */
export class QueueSchemaTooNewError extends Error {
  constructor(found: number, supported: number) {
    super(
      `The queue file has schema version ${found}, newer than the supported ${supported}. Upgrade the agent or use another queue directory.`,
    );
    this.name = 'QueueSchemaTooNewError';
  }
}

export interface OpenQueueOptions {
  /** The directory that holds the queue file. Created (mode 0700 on POSIX) when missing. */
  readonly dir: string;
  readonly fileName?: string;
  /** The clock, injected for tests. */
  readonly now?: () => Date;
}

class IntegrityError extends Error {}

function sqliteCode(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'errcode' in error) {
    const code = (error as { errcode: unknown }).errcode;
    return typeof code === 'number' ? code : null;
  }
  return null;
}

const isPosix = process.platform !== 'win32';

/** Restricts the database files to the owner. Windows has no mode bits: the installer sets the directory ACL. */
function restrictPermissions(path: string): QueueOpenReport['permissions'] {
  if (!isPosix) return 'inherited-from-directory';
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
  return 'restricted';
}

function prepare(path: string): {
  db: DatabaseSync;
  migratedFrom: number;
  schemaVersion: number;
  recoveredInFlight: number;
} {
  const db = new DatabaseSync(path);
  try {
    // auto_vacuum only takes effect on a new file, so it comes before the first table.
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    // Take the exclusive lock now, so a second agent fails here and not on its first write.
    db.exec('BEGIN IMMEDIATE');
    db.exec('COMMIT');

    const check = db.prepare('PRAGMA quick_check').all() as unknown as Array<
      Record<string, string>
    >;
    const ok = check.length === 1 && Object.values(check[0] ?? {})[0] === 'ok';
    if (!ok) throw new IntegrityError('quick_check failed');

    const from = Number(
      (db.prepare('PRAGMA user_version').get() as Record<string, number>)
        .user_version,
    );
    if (from > LATEST_SCHEMA_VERSION) {
      throw new QueueSchemaTooNewError(from, LATEST_SCHEMA_VERSION);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= from) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version = ${migration.version}`);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    // A batch that was in flight when the process stopped (clean or not) is simply sent again, with the
    // same batch id; the API answers a repeat with `already_accepted`.
    const recovered = db
      .prepare("UPDATE batches SET state = 'ready' WHERE state = 'in_flight'")
      .run();
    return {
      db,
      migratedFrom: from,
      schemaVersion: LATEST_SCHEMA_VERSION,
      recoveredInFlight: Number(recovered.changes),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function isCorruption(error: unknown): boolean {
  const code = sqliteCode(error);
  return (
    error instanceof IntegrityError ||
    code === SQLITE_CORRUPT ||
    code === SQLITE_NOTADB
  );
}

function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Moves a corrupt database (and its WAL and shared-memory files) aside and keeps only the newest few. */
function moveAside(dir: string, fileName: string, now: Date): string {
  const target = `${fileName}.corrupt-${stamp(now)}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const source = join(dir, `${fileName}${suffix}`);
    if (!existsSync(source)) continue;
    if (suffix === '') renameSync(source, join(dir, target));
    else rmSync(source, { force: true });
  }
  const old = readdirSync(dir)
    .filter((name) => name.startsWith(`${fileName}.corrupt-`))
    .sort();
  for (const name of old.slice(
    0,
    Math.max(0, old.length - KEEP_CORRUPT_FILES),
  )) {
    rmSync(join(dir, name), { force: true });
  }
  return target;
}

/**
 * Opens (and creates, migrates and, when needed, recovers) the queue. Throws `QueueLockedError` when another
 * process owns the file and `QueueSchemaTooNewError` for a file from a newer agent; those are never "recovered".
 */
export function openQueue(options: OpenQueueOptions): SqliteQueueStore {
  const fileName = options.fileName ?? QUEUE_FILE_NAME;
  const now = options.now ?? (() => new Date());
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  if (isPosix) chmodSync(options.dir, 0o700);
  const path = join(options.dir, fileName);

  let corruptFileName: string | null = null;
  let opened: ReturnType<typeof prepare>;
  try {
    opened = prepare(path);
  } catch (error) {
    const code = sqliteCode(error);
    if (code === SQLITE_BUSY || code === SQLITE_LOCKED) {
      throw new QueueLockedError();
    }
    if (!isCorruption(error)) throw error;
    corruptFileName = moveAside(options.dir, fileName, now());
    opened = prepare(path);
  }

  const permissions = restrictPermissions(path);
  const store = new SqliteQueueStore(opened.db, path, {
    schemaVersion: opened.schemaVersion,
    migratedFrom: opened.migratedFrom,
    recoveredFromCorruption: corruptFileName !== null,
    recoveredInFlightBatches: opened.recoveredInFlight,
    corruptFileName,
    permissions,
  });
  if (corruptFileName !== null)
    store.recordUnknownGap('corrupt', now().getTime());
  return store;
}
