// Cursor pagination (story E3-5, docs/api/contracts.md section 2.6). Browser-safe.
import {
  CURSOR_MAX_LENGTH,
  PAGE_SIZE_DEFAULT,
  PAGE_SIZE_MAX,
} from '@smd/shared-types';
import { z } from 'zod';

/** An opaque cursor issued by the server (URL-safe characters only). */
export const cursorSchema = z
  .string()
  .min(1)
  .max(CURSOR_MAX_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/, 'Not a cursor issued by the server.');

/**
 * The paging query parameters, to spread into an endpoint's query schema. A `limit` above the maximum is
 * rejected, not clamped, so clients learn the limit. Query strings arrive as text, hence the coercion.
 */
export const paginationQueryShape = {
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PAGE_SIZE_MAX)
    .default(PAGE_SIZE_DEFAULT),
  cursor: cursorSchema.optional(),
};
export const paginationQuerySchema = z.strictObject(paginationQueryShape);
export type PaginationQuery = z.output<typeof paginationQuerySchema>;

export const sortOrderSchema = z.enum(['asc', 'desc']);
export type SortOrder = z.infer<typeof sortOrderSchema>;

/** The envelope of every list response: `{ items, next_cursor }`, `next_cursor` is null on the last page. */
export function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.strictObject({
    items: z.array(item).max(PAGE_SIZE_MAX),
    next_cursor: cursorSchema.nullable(),
  });
}
export type Page<T> = { items: T[]; next_cursor: string | null };
