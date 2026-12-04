// The collector interface every platform adapter implements (E4-2). A collector returns either a value or an
// explicit "unavailable" result: it never returns 0 for something it could not read (CLAUDE.md section 7).
// Collector code must not import transport or queue modules (enforced by a test and by ESLint).
import type { PowerShellHost } from './windows/powershell-host.js';

/** Why a metric has no value. `null` in the sample plus this reason becomes the capability the API shows. */
export type UnavailableReason = 'unsupported' | 'permission_denied' | 'error';

export type CollectorResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | {
      readonly status: 'unavailable';
      readonly reason: UnavailableReason;
      /** A short, non-sensitive note for the log (never a path, user name or command line). */
      readonly detail?: string;
    };

export const ok = <T>(value: T): CollectorResult<T> => ({
  status: 'ok',
  value,
});

export const unavailable = (
  reason: UnavailableReason,
  detail?: string,
): CollectorResult<never> =>
  detail === undefined
    ? { status: 'unavailable', reason }
    : { status: 'unavailable', reason, detail };

/** The metric groups, each with its own schedule (E4-5). */
export type CollectorGroup =
  'fast' | 'slow' | 'devices' | 'top_processes' | 'inventory' | 'system';

export interface Collector<T = unknown> {
  /** A stable id used in logs, diagnostics and capability reports, for example `linux.cpu`. */
  readonly id: string;
  readonly group: CollectorGroup;
  collect(): Promise<CollectorResult<T>>;
}

export type SupportedPlatform = 'linux' | 'windows';

/** The collectors of one operating system. Adapters live in `collectors/linux` and `collectors/windows`. */
export interface PlatformAdapter {
  readonly platform: SupportedPlatform;
  readonly collectors: readonly Collector[];
  /** Windows only: the shared persistent PowerShell host (also used for the default-route query). */
  readonly powershell?: PowerShellHost;
  /** Stops what the collectors started (the PowerShell host, the nvidia-smi process). Called once at shutdown. */
  readonly close?: () => void;
}
