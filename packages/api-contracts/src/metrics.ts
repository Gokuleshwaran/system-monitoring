// A3 `POST /api/v1/agent/metrics`: the metric batch and its acknowledgement (story E3-6,
// docs/api/contracts.md section 4). Browser-safe. The agent builds this shape, the API validates it with the
// same schema, and types are inferred from the schemas.
import {
  API_BASE_PATH,
  MAX_BATCH_SAMPLES,
  MAX_DEVICE_NAME_LENGTH,
  MAX_REQUEST_BODY_BYTES,
  MAX_SAMPLE_AGE_SECONDS,
  MAX_SAMPLE_FUTURE_SKEW_SECONDS,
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

// Every metric is nullable AND optional: `null` or an absent field both mean "unavailable", never 0 (R5).
const pct = z.number().min(0).max(100).nullish();
const count = z.number().int().min(0).nullish();
const celsius = z.number().min(-50).max(150).nullish();
const nonNegative = z.number().min(0).nullish();

/** CPU and RAM samples, 2 s cadence (`metric_samples_fast`). */
export const fastSampleSchema = z
  .strictObject({
    sample_time: utcTimestampSchema,
    cpu_pct: pct,
    cpu_user_pct: pct,
    cpu_system_pct: pct,
    /** Linux only; absent or null elsewhere. */
    load_avg_1: nonNegative,
    mem_used_bytes: count,
    /** Transport-only: the API derives `mem_used_pct` from it and does not store it. */
    mem_total_bytes: z.number().int().min(1).nullish(),
    swap_used_bytes: count,
  })
  .superRefine((sample, ctx) => {
    if (
      sample.mem_used_bytes != null &&
      sample.mem_total_bytes != null &&
      sample.mem_used_bytes > sample.mem_total_bytes
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['mem_used_bytes'],
        message: 'Must not exceed mem_total_bytes.',
      });
    }
  });
export type FastSample = z.infer<typeof fastSampleSchema>;

/** GPU, disk and network totals, 5 s cadence (`metric_samples_slow`). GPU fields are null without a GPU. */
export const slowSampleSchema = z.strictObject({
  sample_time: utcTimestampSchema,
  gpu_util_pct: pct,
  gpu_mem_used_bytes: count,
  gpu_temp_c: celsius,
  gpu_power_w: nonNegative,
  disk_read_bps: count,
  disk_write_bps: count,
  disk_used_pct_max: pct,
  net_rx_bps: count,
  net_tx_bps: count,
});
export type SlowSample = z.infer<typeof slowSampleSchema>;

const deviceName = z.string().min(1).max(MAX_DEVICE_NAME_LENGTH);

/** Per-device samples, 30 s cadence (`metric_device_samples`); only the fields of the device's kind. */
export const deviceSampleSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      sample_time: utcTimestampSchema,
      kind: z.literal('disk'),
      device: deviceName,
      used_bytes: count,
      total_bytes: count,
      read_bps: count,
      write_bps: count,
    })
    .superRefine((sample, ctx) => {
      if (
        sample.used_bytes != null &&
        sample.total_bytes != null &&
        sample.used_bytes > sample.total_bytes
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['used_bytes'],
          message: 'Must not exceed total_bytes.',
        });
      }
    }),
  z.strictObject({
    sample_time: utcTimestampSchema,
    kind: z.literal('nic'),
    device: deviceName,
    rx_bps: count,
    tx_bps: count,
  }),
  z.strictObject({
    sample_time: utcTimestampSchema,
    kind: z.literal('gpu'),
    device: deviceName,
    util_pct: pct,
    mem_used_bytes: count,
    temp_c: celsius,
  }),
]);
export type DeviceSample = z.infer<typeof deviceSampleSchema>;

/**
 * The request body. `reported_ip` is a claim only (R6): the API authenticates the agent first. The total
 * body size (`payload_too_large`) is a byte limit the HTTP layer enforces with `MAX_REQUEST_BODY_BYTES`.
 */
export const metricsBatchSchema = z
  .strictObject({
    batch_id: z.uuid(),
    sent_at: utcTimestampSchema,
    reported_ip: ipAddressSchema,
    /** The machine the samples belong to when it is not the current IP (queued data of an older IP, design 4.1). */
    collected_ip: ipAddressSchema.optional(),
    fast: z.array(fastSampleSchema).default([]),
    slow: z.array(slowSampleSchema).default([]),
    devices: z.array(deviceSampleSchema).default([]),
  })
  .superRefine((batch, ctx) => {
    const total = batch.fast.length + batch.slow.length + batch.devices.length;
    if (total === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'A batch must contain at least one sample.',
        params: { code: 'empty_batch' satisfies ErrorCode },
      });
    } else if (total > MAX_BATCH_SAMPLES) {
      ctx.addIssue({
        code: 'custom',
        message: `A batch holds at most ${MAX_BATCH_SAMPLES} samples.`,
        params: { code: 'batch_too_large' satisfies ErrorCode },
      });
    }
  });
export type MetricsBatch = z.output<typeof metricsBatchSchema>;
export type MetricsBatchInput = z.input<typeof metricsBatchSchema>;

/** The acknowledgement, sent only after the data and the ledger row are committed (R7). */
export const metricsAckSchema = z.strictObject({
  batch_id: z.uuid(),
  /** True when this batch_id was accepted before; the counts are those of the first acceptance. */
  already_accepted: z.boolean(),
  accepted: z.strictObject({
    fast: z.number().int().min(0),
    slow: z.number().int().min(0),
    devices: z.number().int().min(0),
  }),
  /** Samples skipped because the same machine and sample time already existed. */
  duplicate_samples: z.number().int().min(0),
  server_time: utcTimestampSchema,
});
export type MetricsAck = z.infer<typeof metricsAckSchema>;

export const metricsContract = defineEndpoint({
  id: 'A3',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/metrics`,
  auth: 'agent',
  roles: [],
  request: metricsBatchSchema,
  response: metricsAckSchema,
});

/** Codes `parseMetricsBatch` can fail with. All are `400` and not retryable. */
export type MetricsBatchErrorCode = Extract<
  ErrorCode,
  | 'validation_failed'
  | 'empty_batch'
  | 'batch_too_large'
  | 'sample_in_future'
  | 'sample_too_old'
>;

export type MetricsBatchParseResult =
  | { readonly ok: true; readonly batch: MetricsBatch }
  | {
      readonly ok: false;
      readonly code: MetricsBatchErrorCode;
      readonly errors: readonly FieldError[];
    };

/** True when the request body is within the size limit (the API checks this before parsing JSON). */
export function isWithinBodyLimit(bodyBytes: number): boolean {
  return bodyBytes <= MAX_REQUEST_BODY_BYTES;
}

const SAMPLE_ARRAYS = ['fast', 'slow', 'devices'] as const;

type SampleTimeError = FieldError & {
  code: 'sample_in_future' | 'sample_too_old';
};

/** Sample times outside the skew window, as field errors. `now` is injected so tests control the clock. */
export function sampleTimeErrors(
  batch: Pick<MetricsBatch, 'fast' | 'slow' | 'devices'>,
  now: Date,
): SampleTimeError[] {
  // An invalid clock would make every comparison false and silently accept all samples.
  if (Number.isNaN(now.getTime()))
    throw new RangeError('now is not a valid date');
  const latest = now.getTime() + MAX_SAMPLE_FUTURE_SKEW_SECONDS * 1000;
  const earliest = now.getTime() - MAX_SAMPLE_AGE_SECONDS * 1000;
  const errors: SampleTimeError[] = [];
  for (const name of SAMPLE_ARRAYS) {
    batch[name].forEach((sample, index) => {
      const time = parseUtcTimestamp(sample.sample_time)?.getTime();
      if (time === undefined) return;
      const path = `${name}[${index}].sample_time`;
      if (time > latest) {
        errors.push({
          path,
          code: 'sample_in_future',
          message: 'More than 5 minutes after server time.',
        });
      } else if (time < earliest) {
        errors.push({
          path,
          code: 'sample_too_old',
          message: 'Older than 30 days.',
        });
      }
    });
  }
  return errors;
}

/**
 * Validates a metrics batch: schema, sample count and the clock-skew window. A batch is accepted whole or
 * rejected whole (docs/api/contracts.md 2.10), so one bad sample fails the batch with the failing field paths.
 */
export function parseMetricsBatch(
  body: unknown,
  now: Date,
): MetricsBatchParseResult {
  // Cheap guard before the full parse: an oversized batch is rejected without validating each sample.
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>;
    const total = SAMPLE_ARRAYS.reduce((sum, name) => {
      const value = record[name];
      return sum + (Array.isArray(value) ? value.length : 0);
    }, 0);
    if (total > MAX_BATCH_SAMPLES) {
      return {
        ok: false,
        code: 'batch_too_large',
        errors: [
          {
            path: '$',
            code: 'batch_too_large',
            message: `A batch holds at most ${MAX_BATCH_SAMPLES} samples.`,
          },
        ],
      };
    }
  }

  const parsed = metricsBatchSchema.safeParse(body);
  if (!parsed.success) {
    const errors = zodErrorToFieldErrors(parsed.error);
    const specific = errors.find(
      (error) =>
        error.code === 'empty_batch' || error.code === 'batch_too_large',
    );
    return {
      ok: false,
      code: specific
        ? (specific.code as 'empty_batch' | 'batch_too_large')
        : 'validation_failed',
      errors,
    };
  }

  const timeErrors = sampleTimeErrors(parsed.data, now);
  const first = timeErrors[0];
  if (first) return { ok: false, code: first.code, errors: timeErrors };
  return { ok: true, batch: parsed.data };
}
