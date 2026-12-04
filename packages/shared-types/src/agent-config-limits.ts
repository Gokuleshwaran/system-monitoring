// Defaults, floors and ceilings of the agent configuration delivered by the heartbeat (decisions G and M,
// docs/api/contracts.md A2). Browser-safe constants. All intervals are in seconds.

export interface ConfigRange {
  readonly min: number;
  readonly max: number;
  readonly default: number;
}

/** Floor, ceiling and default of each interval and of `top_n`. */
export const AGENT_CONFIG_LIMITS = {
  cpu_mem: { min: 1, max: 30, default: 2 },
  slow: { min: 2, max: 60, default: 5 },
  device: { min: 10, max: 300, default: 30 },
  batch: { min: 2, max: 60, default: 5 },
  // The ceiling is 15 s because a machine is offline after 45 s without a heartbeat (decision J).
  heartbeat: { min: 5, max: 15, default: 15 },
  top_process: { min: 5, max: 60, default: 5 },
  inventory: { min: 10, max: 300, default: 30 },
  top_n: { min: 5, max: 50, default: 20 },
} as const satisfies Record<string, ConfigRange>;

export const INTERVAL_KEYS = [
  'cpu_mem',
  'slow',
  'device',
  'batch',
  'heartbeat',
  'top_process',
  'inventory',
] as const;
export type IntervalKey = (typeof INTERVAL_KEYS)[number];

export const DEFAULT_QUEUE_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_QUEUE_MAX_AGE_HOURS = 24;
export const MAX_NETWORK_INTERFACE_NAME_LENGTH = 128;

/** What an agent can be told to do besides applying a new configuration. */
export const REQUIRED_ACTIONS = ['none', 're_enroll'] as const;
export type RequiredAction = (typeof REQUIRED_ACTIONS)[number];
