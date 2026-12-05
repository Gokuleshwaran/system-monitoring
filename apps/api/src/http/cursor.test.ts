import { describe, expect, it } from 'vitest';
import {
  CURSOR_MAX_AGE_MS,
  decodeInventoryCursor,
  decodeMachineCursor,
  decodeSeekCursor,
  decodeTimeIdCursor,
  encodeInventoryCursor,
  encodeMachineCursor,
  encodeSeekCursor,
  encodeTimeIdCursor,
} from './cursor.js';
import { ApiError } from './errors.js';

const CURSOR = {
  at: '2026-12-05T06:06:25.568835Z',
  id: 'a0000000-0000-4000-8000-000000000001',
};

describe('time and id cursors', () => {
  it('round-trip and are URL-safe', () => {
    const text = encodeTimeIdCursor(CURSOR);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeTimeIdCursor(text)).toEqual(CURSOR);
  });

  it('refuse anything the server did not issue with a 400', () => {
    const b64 = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of [
      '',
      'not-a-cursor',
      b64([1, 2]),
      b64(['2026-12-05T06:06:25Z', CURSOR.id]),
      b64([CURSOR.at, 'not-a-uuid']),
      b64([CURSOR.at, CURSOR.id, 'extra']),
      b64({ at: CURSOR.at, id: CURSOR.id }),
      b64([CURSOR.at, `${CURSOR.id}'; drop table x; --`]),
    ]) {
      expect(() => decodeTimeIdCursor(bad), bad).toThrow(ApiError);
    }
  });
});

describe('machine list cursor (D1)', () => {
  const b64 = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  it('round-trips for the sort and order it was made for', () => {
    const cursor = {
      sort: 'hostname',
      order: 'desc',
      value: 'web-01',
      ip: '10.0.0.5',
    } as const;
    const text = encodeMachineCursor(cursor);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(
      decodeMachineCursor(text, { sort: 'hostname', order: 'desc' }),
    ).toEqual(cursor);
  });

  it('keeps a null sort value (a machine without hostname or heartbeat)', () => {
    const text = encodeMachineCursor({
      sort: 'last_heartbeat_at',
      order: 'asc',
      value: null,
      ip: '10.0.0.5',
    });
    expect(
      decodeMachineCursor(text, { sort: 'last_heartbeat_at', order: 'asc' })
        .value,
    ).toBeNull();
  });

  it('refuses a cursor made for another sort or order', () => {
    const text = encodeMachineCursor({
      sort: 'ip',
      order: 'asc',
      value: '10.0.0.5',
      ip: '10.0.0.5',
    });
    expect(() =>
      decodeMachineCursor(text, { sort: 'hostname', order: 'asc' }),
    ).toThrow(ApiError);
    expect(() =>
      decodeMachineCursor(text, { sort: 'ip', order: 'desc' }),
    ).toThrow(ApiError);
  });

  it('refuses anything the server did not issue with a 400', () => {
    const expected = { sort: 'ip', order: 'asc' } as const;
    for (const bad of [
      '',
      'not-a-cursor',
      b64([]),
      b64(['ip', 'asc', '10.0.0.5']),
      b64(['ip', 'asc', '10.0.0.5', '10.0.0.5', 'extra']),
      b64(['ip', 'asc', '10.0.0.5', '10.0.0.5/24']),
      b64(['ip', 'asc', '10.0.0.5', "10.0.0.5'; drop table x; --"]),
      b64(['ip', 'asc', '10.0.0.6', '10.0.0.5']),
      b64(['ip', 'asc', 5, '10.0.0.5']),
      b64(['ip', 'asc', '10.0.0.5', '010.000.000.005']),
    ]) {
      expect(() => decodeMachineCursor(bad, expected), bad).toThrow(ApiError);
    }
    expect(() =>
      decodeMachineCursor(
        b64(['last_heartbeat_at', 'asc', 'yesterday', '10.0.0.5']),
        {
          sort: 'last_heartbeat_at',
          order: 'asc',
        },
      ),
    ).toThrow(ApiError);
  });
});

describe('inventory cursor (D6)', () => {
  const NOW = new Date('2026-12-05T10:00:00.000Z');
  const BASE = {
    sort: 'cpu_pct',
    order: 'desc',
    capturedKey: '2026-12-05T09:59:00.000000Z',
    offset: 50,
    issuedAtMs: NOW.getTime() - 1000,
  } as const;
  const expected = { sort: 'cpu_pct', order: 'desc' } as const;

  it('round-trips and is URL-safe', () => {
    const text = encodeInventoryCursor(BASE);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeInventoryCursor(text, expected, NOW)).toEqual(BASE);
  });

  it('refuses a cursor the server did not issue as cursor_invalid', () => {
    const b64 = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const ok = [
      BASE.sort,
      BASE.order,
      BASE.capturedKey,
      BASE.offset,
      BASE.issuedAtMs,
    ];
    for (const bad of [
      '',
      'not-a-cursor',
      b64([1]),
      b64([...ok, 'extra']),
      b64(['name', ...ok.slice(1)]), // another sort
      b64([ok[0], 'asc', ...ok.slice(2)]), // another order
      b64([...ok.slice(0, 2), 'yesterday', ...ok.slice(3)]),
      b64([...ok.slice(0, 3), 0, ok[4]]), // offset 0 is never issued
      b64([...ok.slice(0, 3), -5, ok[4]]),
      b64([...ok.slice(0, 3), 1.5, ok[4]]),
      b64([...ok.slice(0, 3), 5001, ok[4]]),
      b64([...ok.slice(0, 4), NOW.getTime() + 3_600_000]), // issued in the future
      b64({ a: 1 }),
    ]) {
      expect(() => decodeInventoryCursor(bad, expected, NOW), bad).toThrow(
        expect.objectContaining({ code: 'cursor_invalid' }),
      );
    }
  });

  it('answers cursor_expired for a cursor older than 15 minutes, and accepts one just inside', () => {
    const old = encodeInventoryCursor({
      ...BASE,
      issuedAtMs: NOW.getTime() - CURSOR_MAX_AGE_MS - 1,
    });
    expect(() => decodeInventoryCursor(old, expected, NOW)).toThrow(
      expect.objectContaining({ code: 'cursor_expired' }),
    );
    const edge = encodeInventoryCursor({
      ...BASE,
      issuedAtMs: NOW.getTime() - CURSOR_MAX_AGE_MS,
    });
    expect(decodeInventoryCursor(edge, expected, NOW).offset).toBe(50);
  });
});

describe('seek cursor (alerts and recommendations)', () => {
  const POSITION = { at: '2026-12-05T10:00:00.123456Z', id: 42 };

  it('round-trips and is URL-safe', () => {
    const text = encodeSeekCursor(POSITION);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeSeekCursor(text)).toEqual(POSITION);
  });

  it('refuses anything the server did not issue as cursor_invalid', () => {
    const b64 = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of [
      '',
      'nope',
      b64([POSITION.at]),
      b64([POSITION.at, 0]),
      b64([POSITION.at, -3]),
      b64([POSITION.at, 1.5]),
      b64([POSITION.at, '42']),
      b64([POSITION.at, 2 ** 60]),
      b64(['yesterday', 1]),
      b64([POSITION.at, 1, 'extra']),
    ]) {
      expect(() => decodeSeekCursor(bad), bad).toThrow(
        expect.objectContaining({ code: 'cursor_invalid' }),
      );
    }
  });
});
