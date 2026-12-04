// Maps a failed read of a host source to the reason a collector reports (E4-8). Shared by every collector so
// "permission denied" and "not present on this host" are told apart from an ordinary failure, and so none of
// them ever turns into a value of 0.
import type { UnavailableReason } from './types.js';

export function classifyReadError(error: unknown): UnavailableReason {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  // The source does not exist on this host (no /proc entry, no NVIDIA tool): the metric is unsupported here.
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'unsupported';
  return 'error';
}
