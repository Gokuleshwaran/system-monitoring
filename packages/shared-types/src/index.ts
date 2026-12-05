// Browser-safe constants and enumerations shared by the agent, the API and the web app.
// Nothing in this package may import Node.js modules or read the environment (enforced by ESLint and by
// `pnpm check:bundle`). Limits, defaults and the error-code catalog are added by the stories that define
// them (docs/api/contracts.md).

export * from './agent-config-limits.js';
export * from './errors.js';
export * from './limits.js';
export * from './process-limits.js';

/** Base path of every route. A future incompatible version would use `/api/v2`. */
export const API_BASE_PATH = '/api/v1';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** How a caller proves who it is (docs/api/contracts.md section 2.3). */
export const AUTH_KINDS = [
  'none',
  'agent',
  'enrollment_token',
  'session',
] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];

/** Dashboard roles (decision D): a single team with two roles. */
export const USER_ROLES = ['viewer', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Operating systems an agent runs on (release 1: Windows and Linux). */
export const OS_FAMILIES = ['windows', 'linux'] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];

/** Derived machine state: offline at 45 s without a heartbeat, stale after 24 h. */
export const MACHINE_STATUSES = ['online', 'offline', 'stale'] as const;
export type MachineStatus = (typeof MACHINE_STATUSES)[number];

/** What an agent reports about GPU support (NVIDIA only in release 1). */
export const GPU_STATUSES = [
  'supported',
  'unsupported',
  'permission_denied',
] as const;
export type GpuStatus = (typeof GPU_STATUSES)[number];

export const ALERT_SEVERITIES = ['warning', 'critical'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** An acknowledged alert is still open; only the server clears an alert. */
export const ALERT_STATUSES = ['open', 'acknowledged', 'cleared'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export * from './secrets.js';
