import { describe, expect, it } from 'vitest';
import { decodeTimeIdCursor, encodeTimeIdCursor } from './cursor.js';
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
