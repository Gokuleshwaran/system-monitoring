// Paging, time-window and chart-bucket constants (docs/api/contracts.md sections 2.6, 2.7 and 2.9).
// Browser-safe constants only.

export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;

/** Cursors are opaque, signed by the server and valid for 15 minutes. */
export const CURSOR_MAX_AGE_SECONDS = 15 * 60;
export const CURSOR_MAX_LENGTH = 512;
export const CURSOR_ERROR_CODES = ['cursor_invalid', 'cursor_expired'] as const;

/** Preset chart ranges (decision I), each ending now. */
export const CHART_RANGES = ['15m', '1h', '6h', '24h', '7d', '30d'] as const;
export type ChartRange = (typeof CHART_RANGES)[number];

export const CHART_RANGE_SECONDS: Readonly<Record<ChartRange, number>> = {
  '15m': 15 * 60,
  '1h': 60 * 60,
  '6h': 6 * 60 * 60,
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60,
  '30d': 30 * 24 * 60 * 60,
};

const DAY_SECONDS = 24 * 60 * 60;

/** An explicit window is at most 30 days and may not start more than 30 days ago. */
export const MAX_WINDOW_SECONDS = 30 * DAY_SECONDS;
export const MAX_WINDOW_AGE_SECONDS = 30 * DAY_SECONDS;

/** Windows up to 24 hours are downsampled from raw samples; longer ones come from hourly rollups. */
export const RAW_MAX_WINDOW_SECONDS = DAY_SECONDS;

/** A history response holds at most this many buckets. */
export const MAX_CHART_POINTS = 400;

/** Allowed bucket sizes. No bucket is smaller than 5 s, so a raw 2-second sample is never returned. */
export const RAW_BUCKET_SECONDS = [5, 15, 60, 300] as const;
export const ROLLUP_BUCKET_SECONDS = [3600, 7200] as const;

export const TIME_RANGE_ERROR_CODES = [
  'time_range_invalid',
  'window_too_large',
] as const;
export type TimeRangeErrorCode = (typeof TIME_RANGE_ERROR_CODES)[number];

// Metric batch limits (story E3-6, docs/api/contracts.md sections 2.9 and 2.10).

/** Request body size limit for ingestion requests (1 MiB). The HTTP layer enforces it: `payload_too_large`. */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/** Samples in one metrics batch, all three arrays together. */
export const MAX_BATCH_SAMPLES = 500;

/** A sample time may be at most this far after server time (clock skew), otherwise `sample_in_future`. */
export const MAX_SAMPLE_FUTURE_SKEW_SECONDS = 5 * 60;

/** A sample time may be at most this old, otherwise `sample_too_old` (the retention window). */
export const MAX_SAMPLE_AGE_SECONDS = 30 * DAY_SECONDS;

/** Length limit of a device name (volume, interface or GPU index). */
export const MAX_DEVICE_NAME_LENGTH = 128;
