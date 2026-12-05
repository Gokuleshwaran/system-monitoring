// A4 `POST /api/v1/agent/processes/top` and A5 `POST /api/v1/agent/processes/inventory` (story E3-7,
// docs/api/contracts.md sections 4 and 8). Browser-safe.
//
// Privacy (CLAUDE.md section 8, rule R3): a process entry holds only pid, name, CPU, memory and start time.
// Every object is strict, so a `command_line`, `environment`, `user` or `path` field is rejected as unknown.
import {
  API_BASE_PATH,
  DEFAULT_TOP_N,
  MAX_INVENTORY_BODY_BYTES,
  MAX_INVENTORY_PROCESSES,
  MAX_PROCESS_NAME_LENGTH,
  MAX_SAMPLE_AGE_SECONDS,
  MAX_SAMPLE_FUTURE_SKEW_SECONDS,
  MAX_TOP_LIST_ENTRIES,
  MAX_TOP_SNAPSHOTS,
} from '@smd/shared-types';
import type { ErrorCode } from '@smd/shared-types';
import {
  ipAddressSchema,
  parseUtcTimestamp,
  utcTimestampSchema,
} from '@smd/validation';
import { z } from 'zod';
import { defineEndpoint } from './endpoint.js';
import { zodErrorToFieldErrors } from './problem.js';
import type { FieldError } from './problem.js';

const pid = z.number().int().min(1);
const name = z.string().min(1).max(MAX_PROCESS_NAME_LENGTH);
// CPU may exceed 100 on a multi-core host, so there is no upper bound; a negative value is invalid.
const cpuPct = z.number().min(0).nullish();
const memBytes = z.number().int().min(0).nullish();

/** An entry of a top list. Its rank is its position in the list (rank = index + 1). */
export const topProcessEntrySchema = z.strictObject({
  pid,
  name,
  cpu_pct: cpuPct,
  mem_bytes: memBytes,
});
export type TopProcessEntry = z.infer<typeof topProcessEntrySchema>;

export const topSnapshotSchema = z.strictObject({
  sample_time: utcTimestampSchema,
  by_cpu: z.array(topProcessEntrySchema).max(MAX_TOP_LIST_ENTRIES),
  by_memory: z.array(topProcessEntrySchema).max(MAX_TOP_LIST_ENTRIES),
});
export type TopSnapshot = z.infer<typeof topSnapshotSchema>;

/** A4 request. `batch_id` and `sent_at` make the request idempotent and let the API estimate clock skew. */
export const topProcessesRequestSchema = z.strictObject({
  batch_id: z.uuid(),
  sent_at: utcTimestampSchema,
  reported_ip: ipAddressSchema,
  /** The machine the snapshots belong to when it is not the current IP (queued data of an older IP, design 4.1). */
  collected_ip: ipAddressSchema.optional(),
  snapshots: z.array(topSnapshotSchema).min(1).max(MAX_TOP_SNAPSHOTS),
});
export type TopProcessesRequest = z.infer<typeof topProcessesRequestSchema>;

export const topProcessesAckSchema = z.strictObject({
  batch_id: z.uuid(),
  already_accepted: z.boolean(),
  /** Snapshots stored. */
  accepted: z.number().int().min(0),
  duplicate_samples: z.number().int().min(0),
  server_time: utcTimestampSchema,
});
export type TopProcessesAck = z.infer<typeof topProcessesAckSchema>;

export const topProcessesContract = defineEndpoint({
  id: 'A4',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/processes/top`,
  auth: 'agent',
  roles: [],
  request: topProcessesRequestSchema,
  response: topProcessesAckSchema,
});

/** An inventory entry. A process is identified by `pid` plus `started_at`, because PIDs are reused. */
export const inventoryProcessSchema = z.strictObject({
  pid,
  name,
  cpu_pct: cpuPct,
  mem_bytes: memBytes,
  started_at: utcTimestampSchema.nullish(),
});
export type InventoryProcess = z.infer<typeof inventoryProcessSchema>;

/** A5 request: the full process list at `captured_at`. */
export const processInventoryRequestSchema = z.strictObject({
  batch_id: z.uuid(),
  sent_at: utcTimestampSchema,
  reported_ip: ipAddressSchema,
  /** The machine the inventory belongs to when it is not the current IP (design 4.1). */
  collected_ip: ipAddressSchema.optional(),
  captured_at: utcTimestampSchema,
  processes: z.array(inventoryProcessSchema).max(MAX_INVENTORY_PROCESSES),
});
export type ProcessInventoryRequest = z.infer<
  typeof processInventoryRequestSchema
>;

export const processInventoryAckSchema = z.strictObject({
  batch_id: z.uuid(),
  already_accepted: z.boolean(),
  process_count: z.number().int().min(0),
  server_time: utcTimestampSchema,
});
export type ProcessInventoryAck = z.infer<typeof processInventoryAckSchema>;

export const processInventoryContract = defineEndpoint({
  id: 'A5',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/processes/inventory`,
  auth: 'agent',
  roles: [],
  request: processInventoryRequestSchema,
  response: processInventoryAckSchema,
});

/** True when an inventory request body is within its 2 MiB limit (otherwise `payload_too_large`). */
export function isWithinInventoryBodyLimit(bodyBytes: number): boolean {
  return bodyBytes <= MAX_INVENTORY_BODY_BYTES;
}

export type ProcessParseErrorCode = Extract<
  ErrorCode,
  | 'validation_failed'
  | 'batch_too_large'
  | 'top_n_exceeded'
  | 'sample_in_future'
  | 'sample_too_old'
>;

export type ProcessParseResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: ProcessParseErrorCode;
      readonly errors: readonly FieldError[];
    };

function fail(
  code: ProcessParseErrorCode,
  path: string,
  message: string,
): { ok: false; code: ProcessParseErrorCode; errors: FieldError[] } {
  return { ok: false, code, errors: [{ path, code, message }] };
}

/** A time outside the skew window (5 minutes ahead, 30 days back) as a field error; `now` is injected for tests. */
function timeError(
  value: string,
  path: string,
  now: Date,
): { ok: false; code: ProcessParseErrorCode; errors: FieldError[] } | null {
  const time = parseUtcTimestamp(value)?.getTime();
  if (time === undefined) return null;
  if (time > now.getTime() + MAX_SAMPLE_FUTURE_SKEW_SECONDS * 1000)
    return fail(
      'sample_in_future',
      path,
      'More than 5 minutes after server time.',
    );
  if (time < now.getTime() - MAX_SAMPLE_AGE_SECONDS * 1000)
    return fail('sample_too_old', path, 'Older than 30 days.');
  return null;
}

const arrayLength = (value: unknown): number =>
  Array.isArray(value) ? value.length : 0;

/**
 * Validates a top-process request. `topN` is the machine's configured top-N (decision M: 5 to 50, default
 * 20): a ranked list longer than it is rejected with `top_n_exceeded`, more than 100 snapshots with
 * `batch_too_large`. With `now`, a snapshot time outside the skew window of contracts 2.9 is rejected too
 * (`sample_in_future`, `sample_too_old`). A request is accepted whole or rejected whole.
 */
export function parseTopProcesses(
  body: unknown,
  topN: number = DEFAULT_TOP_N,
  now?: Date,
): ProcessParseResult<TopProcessesRequest> {
  if (typeof body === 'object' && body !== null) {
    const snapshots = (body as Record<string, unknown>)['snapshots'];
    if (arrayLength(snapshots) > MAX_TOP_SNAPSHOTS) {
      return fail(
        'batch_too_large',
        'snapshots',
        `At most ${MAX_TOP_SNAPSHOTS} snapshots per request.`,
      );
    }
    if (Array.isArray(snapshots)) {
      for (const [index, snapshot] of snapshots.entries()) {
        if (typeof snapshot !== 'object' || snapshot === null) continue;
        for (const list of ['by_cpu', 'by_memory'] as const) {
          if (arrayLength((snapshot as Record<string, unknown>)[list]) > topN) {
            return fail(
              'top_n_exceeded',
              `snapshots[${index}].${list}`,
              `At most ${topN} entries (the machine's top-N).`,
            );
          }
        }
      }
    }
  }
  const parsed = topProcessesRequestSchema.safeParse(body);
  if (parsed.success && now !== undefined) {
    for (const [index, snapshot] of parsed.data.snapshots.entries()) {
      const failure = timeError(
        snapshot.sample_time,
        `snapshots[${index}].sample_time`,
        now,
      );
      if (failure) return failure;
    }
  }
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        code: 'validation_failed',
        errors: zodErrorToFieldErrors(parsed.error),
      };
}

/**
 * Validates an inventory request: more than 5000 processes is `batch_too_large`; with `now`, a `captured_at` outside
 * the skew window is rejected (a future time would block every later inventory from replacing it).
 */
export function parseProcessInventory(
  body: unknown,
  now?: Date,
): ProcessParseResult<ProcessInventoryRequest> {
  if (typeof body === 'object' && body !== null) {
    const processes = (body as Record<string, unknown>)['processes'];
    if (arrayLength(processes) > MAX_INVENTORY_PROCESSES) {
      return fail(
        'batch_too_large',
        'processes',
        `At most ${MAX_INVENTORY_PROCESSES} processes per inventory.`,
      );
    }
  }
  const parsed = processInventoryRequestSchema.safeParse(body);
  if (parsed.success && now !== undefined) {
    const failure = timeError(parsed.data.captured_at, 'captured_at', now);
    if (failure) return failure;
  }
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        code: 'validation_failed',
        errors: zodErrorToFieldErrors(parsed.error),
      };
}
