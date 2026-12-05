import { describe, expect, it } from 'vitest';
import {
  decodeMachineCursor,
  decodeTimeIdCursor,
  encodeMachineCursor,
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
