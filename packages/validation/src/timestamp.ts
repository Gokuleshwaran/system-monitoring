// RFC 3339 UTC timestamps with milliseconds and a `Z` suffix (rule R4, docs/api/contracts.md). Browser-safe.
import { z } from 'zod';

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const UTC_TIMESTAMP_MESSAGE =
  'Use RFC 3339 UTC with milliseconds, for example 2026-12-03T10:15:30.123Z.';

/**
 * Parses a strict UTC timestamp: `YYYY-MM-DDTHH:mm:ss.sssZ`, a real calendar date and time. A timestamp
 * without an offset, with an offset other than `Z`, or without milliseconds returns `null`.
 */
export function parseUtcTimestamp(text: unknown): Date | null {
  if (typeof text !== 'string' || !UTC_TIMESTAMP.test(text)) return null;
  const date = new Date(text);
  // Round-tripping rejects impossible dates such as 2026-02-30.
  return Number.isNaN(date.getTime()) || date.toISOString() !== text
    ? null
    : date;
}

export function formatUtcTimestamp(date: Date): string {
  return date.toISOString();
}

export const utcTimestampSchema = z
  .string()
  .refine((value) => parseUtcTimestamp(value) !== null, {
    message: UTC_TIMESTAMP_MESSAGE,
  })
  .brand<'UtcTimestamp'>();
export type UtcTimestamp = z.infer<typeof utcTimestampSchema>;
