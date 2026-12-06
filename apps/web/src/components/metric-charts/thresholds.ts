// Colour levels of a value (E8-9, decision J): CPU, memory and disk warn at 85 % and are critical at 95 %; the GPU warns
// at 90 % and has no critical level. The alert rules also require the value to be sustained (5 minutes for CPU, memory
// and GPU); a dashboard shows the level of the value it displays right now, so a brief spike is marked but does not
// raise an alert by itself. The level is always shown as text as well as colour.
export type MetricKind = 'cpu' | 'memory' | 'disk' | 'gpu';
export type Level = 'normal' | 'warning' | 'critical';

const THRESHOLDS: Readonly<
  Record<MetricKind, { warning: number; critical: number | null }>
> = {
  cpu: { warning: 85, critical: 95 },
  memory: { warning: 85, critical: 95 },
  disk: { warning: 85, critical: 95 },
  gpu: { warning: 90, critical: null },
};

export function thresholdsFor(kind: MetricKind) {
  return THRESHOLDS[kind];
}

export function levelFor(kind: MetricKind, pct: number | null): Level | null {
  if (pct === null) return null;
  const { warning, critical } = THRESHOLDS[kind];
  if (critical !== null && pct >= critical) return 'critical';
  return pct >= warning ? 'warning' : 'normal';
}

export const LEVEL_TEXT: Readonly<Record<Level, string>> = {
  normal: 'Normal',
  warning: 'Warning',
  critical: 'Critical',
};
