// Opaque cursors (docs/api/contracts.md section 2.6): the position after the last item of a page, as URL-safe
// text the client sends back unchanged. A cursor that does not decode to the expected shape is a 400, never an
// error of the server.
import { parseMachineIp } from '@smd/validation';
import { ApiError } from './errors.js';

export interface TimeIdCursor {
  /** UTC timestamp with microseconds, exactly as the database printed it. */
  readonly at: string;
  readonly id: string;
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeTimeIdCursor(cursor: TimeIdCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), 'utf8').toString(
    'base64url',
  );
}

export function decodeTimeIdCursor(text: string): TimeIdCursor {
  const invalid = () =>
    new ApiError('validation_failed', { detail: 'The cursor is not valid.' });
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(text, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      TIMESTAMP.test(parsed[0]) &&
      UUID.test(parsed[1])
    ) {
      return { at: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw invalid();
}

/** A cursor over a monotonically increasing numeric id (the audit log): the id of the last item of the page. */
export function encodeIdCursor(id: number): string {
  return Buffer.from(String(id), 'utf8').toString('base64url');
}

export function decodeIdCursor(text: string): number {
  const decoded = Buffer.from(text, 'base64url').toString('utf8');
  if (/^[1-9][0-9]{0,15}$/.test(decoded)) {
    const id = Number(decoded);
    if (Number.isSafeInteger(id)) return id;
  }
  throw new ApiError('validation_failed', {
    detail: 'The cursor is not valid.',
  });
}

/**
 * The cursor of the machine list (D1): the sort and order it was made for, the sort value of the last item
 * (null for a machine without a hostname or a heartbeat, which sort last) and its IP, the unique tie-breaker.
 * A cursor made for another sort or order is a 400: it would skip or repeat machines.
 */
export interface MachineCursor {
  readonly sort: 'ip' | 'hostname' | 'last_heartbeat_at';
  readonly order: 'asc' | 'desc';
  readonly value: string | null;
  readonly ip: string;
}

export function encodeMachineCursor(cursor: MachineCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.sort, cursor.order, cursor.value, cursor.ip]),
    'utf8',
  ).toString('base64url');
}

export function decodeMachineCursor(
  text: string,
  expected: { sort: MachineCursor['sort']; order: MachineCursor['order'] },
): MachineCursor {
  const invalid = () =>
    new ApiError('validation_failed', { detail: 'The cursor is not valid.' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) throw invalid();
  const [sort, order, value, ip] = parsed as unknown[];
  const ipResult = parseMachineIp(ip);
  if (
    sort !== expected.sort ||
    order !== expected.order ||
    !ipResult.ok ||
    ipResult.ip !== ip ||
    !(
      value === null ||
      (typeof value === 'string' && value.length <= MAX_CURSOR_VALUE)
    ) ||
    (sort === 'ip' && value !== ip) ||
    (sort === 'last_heartbeat_at' &&
      value !== null &&
      !TIMESTAMP.test(value as string))
  ) {
    throw invalid();
  }
  return {
    sort: expected.sort,
    order: expected.order,
    value: value as string | null,
    ip: ipResult.ip,
  };
}

const MAX_CURSOR_VALUE = 253;

/** The age after which a cursor is refused with `cursor_expired` (the error catalog states 15 minutes). */
export const CURSOR_MAX_AGE_MS = 15 * 60 * 1000;
const CURSOR_FUTURE_TOLERANCE_MS = 60 * 1000;
const MAX_INVENTORY_OFFSET = 5000;

/**
 * The cursor of the process inventory (D6): where the next page starts, tied to the sort and order it was issued
 * for, to the capture time of the inventory it was read from (a newer inventory makes the next call
 * `cursor_expired`) and to the moment it was issued (older than 15 minutes is `cursor_expired` too).
 */
export interface InventoryCursor {
  readonly sort: 'cpu_pct' | 'mem_bytes' | 'name' | 'pid';
  readonly order: 'asc' | 'desc';
  readonly capturedKey: string;
  readonly offset: number;
  readonly issuedAtMs: number;
}

export function encodeInventoryCursor(cursor: InventoryCursor): string {
  return Buffer.from(
    JSON.stringify([
      cursor.sort,
      cursor.order,
      cursor.capturedKey,
      cursor.offset,
      cursor.issuedAtMs,
    ]),
    'utf8',
  ).toString('base64url');
}

export function decodeInventoryCursor(
  text: string,
  expected: {
    sort: InventoryCursor['sort'];
    order: InventoryCursor['order'];
  },
  now: Date,
): InventoryCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw new ApiError('cursor_invalid');
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) {
    throw new ApiError('cursor_invalid');
  }
  const [sort, order, capturedKey, offset, issuedAtMs] = parsed as unknown[];
  if (
    sort !== expected.sort ||
    order !== expected.order ||
    typeof capturedKey !== 'string' ||
    !TIMESTAMP.test(capturedKey) ||
    typeof offset !== 'number' ||
    !Number.isInteger(offset) ||
    offset < 1 ||
    offset > MAX_INVENTORY_OFFSET ||
    typeof issuedAtMs !== 'number' ||
    !Number.isSafeInteger(issuedAtMs) ||
    issuedAtMs > now.getTime() + CURSOR_FUTURE_TOLERANCE_MS
  ) {
    throw new ApiError('cursor_invalid');
  }
  if (now.getTime() - issuedAtMs > CURSOR_MAX_AGE_MS) {
    throw new ApiError('cursor_expired');
  }
  return {
    sort: expected.sort,
    order: expected.order,
    capturedKey,
    offset,
    issuedAtMs,
  };
}

/**
 * The cursor of newest-first lists keyed by a time and a numeric id (alerts by `opened_at`, recommendations by
 * `created_at`): the time exactly as the database printed it and the id, the unique tie-breaker.
 */
export interface SeekCursor {
  readonly at: string;
  readonly id: number;
}

export function encodeSeekCursor(cursor: SeekCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), 'utf8').toString(
    'base64url',
  );
}

export function decodeSeekCursor(text: string): SeekCursor {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(text, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      TIMESTAMP.test(parsed[0]) &&
      typeof parsed[1] === 'number' &&
      Number.isSafeInteger(parsed[1]) &&
      parsed[1] >= 1
    ) {
      return { at: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw new ApiError('cursor_invalid');
}
