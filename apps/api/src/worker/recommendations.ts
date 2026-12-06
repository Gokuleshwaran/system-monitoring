// Recommendation templates (E9-11, docs/analytics/design.md 3.9). Pure: a context in, advisory text and an evidence
// snapshot out. The text is advice only: nothing is remediated, process data is names, CPU and memory only (never a
// command line), and anything that was not available says so instead of being invented.
import type { Evidence, Recommendation } from './lifecycle.js';

export interface ProcessRow {
  readonly name: string;
  readonly cpuPct: number | null;
  readonly memBytes: number | null;
}

export interface ProcessSnapshot {
  readonly sampledAtMs: number;
  readonly byCpu: readonly ProcessRow[];
  readonly byMem: readonly ProcessRow[];
}

export type TimeToFull =
  | { readonly kind: 'estimate'; readonly days: number }
  | { readonly kind: 'not_growing' }
  | { readonly kind: 'not_enough_data' };

export interface RecContext {
  readonly machineIp: string;
  readonly ruleKey: string;
  readonly severity: 'warning' | 'critical';
  readonly subject: string;
  /** The evidence the alert carries (thresholds, window, avg/min/max, rule version, heartbeat age). */
  readonly alertEvidence: Evidence;
  /** The nearest top-process snapshot within 60 seconds, or null when there was none. */
  readonly processes: ProcessSnapshot | null;
  readonly disk?: {
    readonly usedBytes: number;
    readonly totalBytes: number;
    readonly timeToFull: TimeToFull;
  };
  readonly ram?: {
    readonly usedBytes: number | null;
    readonly totalBytes: number | null;
    readonly swapUsedBytes: number | null;
  };
  readonly gpu?: {
    readonly utilPct: number | null;
    readonly memUsedBytes: number | null;
    readonly tempC: number | null;
  };
  readonly offline?: {
    readonly lastHeartbeatAtMs: number | null;
    readonly queueDepth: number | null;
    readonly queueOldestAtMs: number | null;
  };
}

const DAY_SECONDS = 86_400;
/** A growth estimate is shown only when at least this much data exists (design 3.9). */
export const MIN_DATA_SECONDS_FOR_ESTIMATE = DAY_SECONDS;
const MAX_ESTIMATE_DAYS = 365;
const TOP_N = 5;

/**
 * Straight-line time to full from the slope of used bytes over the last 24 hours. Needs at least 24 hours of data,
 * a positive slope and an estimate under a year; otherwise it says "not growing" or "not enough data". It is an
 * estimate for the reader and never drives an alert.
 */
export function estimateTimeToFull(input: {
  readonly slopeBytesPerSecond: number | null;
  readonly freeBytes: number;
  readonly oldestSampleAgeSeconds: number | null;
}): TimeToFull {
  if (
    input.oldestSampleAgeSeconds === null ||
    input.oldestSampleAgeSeconds < MIN_DATA_SECONDS_FOR_ESTIMATE
  ) {
    return { kind: 'not_enough_data' };
  }
  const slope = input.slopeBytesPerSecond;
  if (slope === null || !Number.isFinite(slope) || slope <= 0) {
    return { kind: 'not_growing' };
  }
  const days = Math.max(input.freeBytes, 0) / slope / DAY_SECONDS;
  return days > MAX_ESTIMATE_DAYS
    ? { kind: 'not_growing' }
    : { kind: 'estimate', days };
}

/** A process name is data from a host: strip control characters, cap the length, never trust it as markup. */
export function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned === '' ? '(unnamed)' : cleaned.slice(0, 64);
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return 'not available';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = Math.max(bytes, 0);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function pct(value: number | null): string {
  return value === null ? 'not available' : `${value.toFixed(1)}%`;
}

function num(evidence: Evidence, key: string): number | null {
  const value = evidence[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  if (seconds < 5_400) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 129_600) return `${Math.round(seconds / 3_600)} hours`;
  return `${Math.round(seconds / 86_400)} days`;
}

function topLines(
  rows: readonly ProcessRow[],
  value: (row: ProcessRow) => string,
): string[] {
  return rows
    .slice(0, TOP_N)
    .map((row) => `- ${cleanName(row.name)}: ${value(row)}`);
}

function processEvidence(ctx: RecContext): Evidence {
  const snapshot = ctx.processes;
  if (snapshot === null) return { process_data: 'not_available' };
  return {
    process_data: 'available',
    process_snapshot_at: new Date(snapshot.sampledAtMs).toISOString(),
    top_cpu_processes: snapshot.byCpu.slice(0, TOP_N).map((row) => ({
      name: cleanName(row.name),
      cpu_pct: row.cpuPct,
    })),
    top_mem_processes: snapshot.byMem.slice(0, TOP_N).map((row) => ({
      name: cleanName(row.name),
      mem_bytes: row.memBytes,
    })),
  };
}

function baseEvidence(ctx: RecContext): Record<string, unknown> {
  const e = ctx.alertEvidence;
  return {
    rule_key: ctx.ruleKey,
    severity: ctx.severity,
    subject: ctx.subject,
    rule_version: e['rule_version'] ?? null,
    window_start: e['window_start'] ?? null,
    window_end: e['window_end'] ?? null,
    window_seconds: e['window_seconds'] ?? null,
    warning_threshold: e['warning_threshold'] ?? null,
    critical_threshold: e['critical_threshold'] ?? null,
    observed_avg: num(e, 'avg'),
    observed_min: num(e, 'min'),
    observed_max: num(e, 'max'),
  };
}

function observedLine(ctx: RecContext): string {
  const e = ctx.alertEvidence;
  const windowSeconds = num(e, 'window_seconds');
  const span =
    windowSeconds !== null && windowSeconds > 0
      ? ` over ${formatDuration(windowSeconds)}`
      : '';
  return `Average ${pct(num(e, 'avg'))}, minimum ${pct(num(e, 'min'))}, maximum ${pct(num(e, 'max'))}${span}.`;
}

function renderCpu(ctx: RecContext): Recommendation {
  const lines = [observedLine(ctx)];
  if (ctx.processes === null) {
    lines.push(
      'Top processes: not available (no process snapshot within 60 seconds).',
    );
  } else {
    lines.push(
      'Top processes by CPU:',
      ...topLines(ctx.processes.byCpu, (r) => pct(r.cpuPct)),
    );
  }
  lines.push(
    'Next step: check whether these processes are expected on this machine.',
  );
  return {
    title: `High CPU use on ${ctx.machineIp}`,
    detail: lines.join('\n'),
    evidence: { ...baseEvidence(ctx), ...processEvidence(ctx) },
  };
}

function renderRam(ctx: RecContext): Recommendation {
  const lines = [observedLine(ctx)];
  const ram = ctx.ram;
  if (ram !== undefined) {
    const available =
      ram.totalBytes !== null && ram.usedBytes !== null
        ? Math.max(ram.totalBytes - ram.usedBytes, 0)
        : null;
    lines.push(
      `Memory in use ${formatBytes(ram.usedBytes)} of ${formatBytes(ram.totalBytes)}, available ${formatBytes(available)}.`,
    );
    if (ram.swapUsedBytes !== null)
      lines.push(`Swap in use: ${formatBytes(ram.swapUsedBytes)}.`);
  }
  if (ctx.processes === null) {
    lines.push(
      'Top processes: not available (no process snapshot within 60 seconds).',
    );
  } else {
    lines.push(
      'Top processes by memory:',
      ...topLines(ctx.processes.byMem, (r) => formatBytes(r.memBytes)),
    );
  }
  lines.push(
    'Next step: check whether these processes are expected, and whether memory use keeps growing.',
  );
  return {
    title: `High memory use on ${ctx.machineIp}`,
    detail: lines.join('\n'),
    evidence: {
      ...baseEvidence(ctx),
      ...processEvidence(ctx),
      memory_used_bytes: ram?.usedBytes ?? null,
      memory_total_bytes: ram?.totalBytes ?? null,
      swap_used_bytes: ram?.swapUsedBytes ?? null,
    },
  };
}

function renderDisk(ctx: RecContext): Recommendation {
  const disk = ctx.disk;
  const usedPct =
    disk !== undefined && disk.totalBytes > 0
      ? (disk.usedBytes / disk.totalBytes) * 100
      : num(ctx.alertEvidence, 'max');
  const lines: string[] = [];
  let free: number | null = null;
  if (disk !== undefined) {
    free = Math.max(disk.totalBytes - disk.usedBytes, 0);
    lines.push(
      `Used ${formatBytes(disk.usedBytes)}, free ${formatBytes(free)}, total ${formatBytes(disk.totalBytes)}.`,
    );
    const ttf = disk.timeToFull;
    if (ttf.kind === 'estimate') {
      lines.push(
        `Estimate: at the growth of the last 24 hours this volume could be full in about ${formatDuration(ttf.days * DAY_SECONDS)}. This is a straight-line estimate, not a forecast.`,
      );
    } else if (ttf.kind === 'not_growing') {
      lines.push(
        'Growth estimate: this volume is not growing in a way that would fill it within a year.',
      );
    } else {
      lines.push(
        'Growth estimate: not enough data (at least 24 hours are needed).',
      );
    }
  } else {
    lines.push('Volume size details: not available.');
  }
  lines.push(
    `Next step: free up space on volume ${ctx.subject}, or check what is growing on it.`,
  );
  return {
    title: `Volume ${ctx.subject} is ${usedPct === null ? 'nearly' : `${Math.round(usedPct)}%`} full`,
    detail: lines.join('\n'),
    evidence: {
      ...baseEvidence(ctx),
      volume: ctx.subject,
      used_bytes: disk?.usedBytes ?? null,
      total_bytes: disk?.totalBytes ?? null,
      free_bytes: free,
      time_to_full:
        disk === undefined ? { kind: 'not_enough_data' } : disk.timeToFull,
    },
  };
}

function renderGpu(ctx: RecContext): Recommendation {
  const e = ctx.alertEvidence;
  const windowSeconds = num(e, 'window_seconds');
  const avg = num(e, 'avg');
  const gpu = ctx.gpu;
  const lines = [observedLine(ctx)];
  if (gpu !== undefined) {
    lines.push(
      `Latest: utilization ${pct(gpu.utilPct)}, memory used ${formatBytes(gpu.memUsedBytes)}, temperature ${gpu.tempC === null ? 'not available' : `${gpu.tempC.toFixed(0)} °C`}.`,
    );
  }
  lines.push(
    'Next step: check which workloads are using this GPU and whether that is expected.',
  );
  return {
    title: `GPU ${ctx.subject} is at ${avg === null ? 'a high level' : `${Math.round(avg)}%`}${windowSeconds !== null && windowSeconds > 0 ? ` for ${formatDuration(windowSeconds)}` : ''}`,
    detail: lines.join('\n'),
    evidence: {
      ...baseEvidence(ctx),
      gpu_index: ctx.subject,
      gpu_util_pct: gpu?.utilPct ?? null,
      gpu_mem_used_bytes: gpu?.memUsedBytes ?? null,
      gpu_temp_c: gpu?.tempC ?? null,
    },
  };
}

function iso(ms: number | null | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms)
    ? new Date(ms).toISOString()
    : null;
}

function renderOffline(ctx: RecContext): Recommendation {
  const age = num(ctx.alertEvidence, 'heartbeat_age_seconds');
  const offline = ctx.offline;
  const last = iso(offline?.lastHeartbeatAtMs);
  const oldest = iso(offline?.queueOldestAtMs);
  const depth = offline?.queueDepth;
  const lines = [`Last heartbeat: ${last ?? 'not available'}.`];
  if (typeof depth === 'number') {
    lines.push(
      `Queue reported at the last contact: ${depth} batches waiting${oldest === null ? '' : `, oldest from ${oldest}`}.`,
    );
  } else {
    lines.push('Queue at the last contact: not reported.');
  }
  lines.push(
    'Next steps: check that the machine is powered on, that the monitoring agent service is running, and that the network path to the server is up.',
  );
  return {
    title: `No heartbeat from ${ctx.machineIp}${age === null ? '' : ` for ${formatDuration(age)}`}`,
    detail: lines.join('\n'),
    evidence: {
      ...baseEvidence(ctx),
      last_heartbeat_at: last,
      heartbeat_age_seconds: age,
      last_queue_depth: typeof depth === 'number' ? depth : null,
      last_queue_oldest_at: oldest,
    },
  };
}

/** The recommendation for an alert, or null for a rule that has no template. */
export function renderRecommendation(ctx: RecContext): Recommendation | null {
  switch (ctx.ruleKey) {
    case 'cpu_high':
      return renderCpu(ctx);
    case 'ram_high':
      return renderRam(ctx);
    case 'disk_high':
      return renderDisk(ctx);
    case 'gpu_high':
      return renderGpu(ctx);
    case 'offline':
      return renderOffline(ctx);
    default:
      return null;
  }
}
