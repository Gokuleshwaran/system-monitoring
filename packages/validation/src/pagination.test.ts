import { CURSOR_ERROR_CODES, ERROR_CATALOG } from '@smd/shared-types';
import { CURSOR_MAX_AGE_SECONDS } from '@smd/shared-types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  cursorSchema,
  pageSchema,
  paginationQuerySchema,
  sortOrderSchema,
} from './index.js';

describe('page size (AC1)', () => {
  it('defaults to 50', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ limit: 50 });
  });

  it('accepts 1 to 200, including text from a query string', () => {
    expect(paginationQuerySchema.parse({ limit: 1 }).limit).toBe(1);
    expect(paginationQuerySchema.parse({ limit: 200 }).limit).toBe(200);
    expect(paginationQuerySchema.parse({ limit: '75' }).limit).toBe(75);
  });

  it('rejects a limit above the maximum instead of clamping it', () => {
    const result = paginationQuerySchema.safeParse({ limit: 201 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.code).toBe('too_big');
    expect(paginationQuerySchema.safeParse({ limit: '5000' }).success).toBe(
      false,
    );
  });

  it.each([0, -5, 1.5, 'abc', '', null])('rejects limit %j', (limit) => {
    expect(paginationQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  it('rejects unknown query parameters (strict)', () => {
    expect(paginationQuerySchema.safeParse({ page: 2 }).success).toBe(false);
  });
});

describe('cursors (AC5)', () => {
  it('accepts an opaque URL-safe cursor', () => {
    expect(cursorSchema.safeParse('eyJvIjoxMn0.sig-123_abc').success).toBe(
      false,
    ); // a dot is not URL-safe base64url: only A-Z a-z 0-9 _ -
    expect(cursorSchema.safeParse('eyJvIjoxMn0_sig-123_abc').success).toBe(
      true,
    );
    expect(paginationQuerySchema.parse({ cursor: 'abc_DEF-123' }).cursor).toBe(
      'abc_DEF-123',
    );
  });

  it.each(['', 'a b', 'a/b', 'a+b', '<script>', 'x'.repeat(513)])(
    'rejects the malformed cursor %j',
    (cursor) => {
      expect(cursorSchema.safeParse(cursor).success).toBe(false);
      expect(paginationQuerySchema.safeParse({ cursor }).success).toBe(false);
    },
  );

  it('maps an invalid or expired cursor to specific 400 error codes', () => {
    expect(CURSOR_ERROR_CODES).toEqual(['cursor_invalid', 'cursor_expired']);
    for (const code of CURSOR_ERROR_CODES) {
      expect(ERROR_CATALOG[code].status).toBe(400);
      expect(ERROR_CATALOG[code].retryable).toBe(false);
    }
    expect(CURSOR_MAX_AGE_SECONDS).toBe(900);
  });
});

describe('page envelope and sort order', () => {
  const page = pageSchema(z.strictObject({ id: z.number() }));

  it('holds items and next_cursor, which is null on the last page', () => {
    expect(page.parse({ items: [{ id: 1 }], next_cursor: 'abc' })).toEqual({
      items: [{ id: 1 }],
      next_cursor: 'abc',
    });
    expect(page.parse({ items: [], next_cursor: null }).next_cursor).toBeNull();
  });

  it('rejects a missing next_cursor, extra fields and more than 200 items', () => {
    expect(page.safeParse({ items: [] }).success).toBe(false);
    expect(
      page.safeParse({ items: [], next_cursor: null, total: 5 }).success,
    ).toBe(false);
    const tooMany = Array.from({ length: 201 }, (_, id) => ({ id }));
    expect(page.safeParse({ items: tooMany, next_cursor: null }).success).toBe(
      false,
    );
  });

  it('allows ascending and descending order only', () => {
    expect(sortOrderSchema.parse('asc')).toBe('asc');
    expect(sortOrderSchema.parse('desc')).toBe('desc');
    expect(sortOrderSchema.safeParse('random').success).toBe(false);
  });
});
