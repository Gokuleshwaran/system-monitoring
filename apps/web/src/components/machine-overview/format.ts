// Number formatting for the overview (E8-8). A missing value is "n/a", never 0 (CLAUDE.md section 7).
const UNITS = ['B', 'kB', 'MB', 'GB', 'TB'] as const;

function scaled(value: number): string {
  let n = value;
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${i === 0 ? n.toFixed(0) : n.toFixed(1)} ${UNITS[i]}`;
}

export const NOT_AVAILABLE = 'n/a';

export function formatBytes(value: number | null): string {
  return value === null ? NOT_AVAILABLE : scaled(value);
}

/** The API's `*_bps` fields are bytes per second (the agent derives them from byte counters). */
export function formatRate(value: number | null): string {
  return value === null ? NOT_AVAILABLE : `${scaled(value)}/s`;
}

export function formatPct(value: number | null): string {
  return value === null ? NOT_AVAILABLE : `${value.toFixed(1)} %`;
}

export function formatNumber(value: number | null, unit = ''): string {
  return value === null ? NOT_AVAILABLE : `${value.toFixed(1)}${unit}`;
}
